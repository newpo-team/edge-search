# Architecture

edge-search runs full-text search inside Cloudflare Workers, with the index stored where Cloudflare already keeps
data: R2 (snapshots, staging, backups), D1 and Durable Object SQLite (FTS5 indexes). There is no always-on server;
an idle index costs storage only.

```
 your Worker ──► edge-search (same isolate)  or  ──► search Worker (service binding RPC / HTTP)
                    │
     ┌──────────────┼────────────────────────────┬──────────────────────────────┐
     ▼              ▼                            ▼                              ▼
  memory         sqlite (FTS5)                sharded                        segments (design only)
  isolate RAM,   one D1 database or one       N sqlite shards, hash(id)      immutable index segments in
  snapshot in R2 Durable Object, ≤ 10 GB      routing, scatter-gather        R2 for 100M+ docs
```

All backends implement `SearchIndex` and pass one contract test suite (`packages/core/testing/contract.ts`), so an
application can change backend without touching its search calls.

## Shared core

`@edge-search/core` holds everything that must behave identically across backends:

- **Analyzer** (`text.ts`): Unicode word splitting, NFKD accent folding, `Intl.Segmenter` for scripts without spaces,
  stop words, plural stemming, synonyms. Backends index the analyzer's _terms_, never raw text, so a query term
  matches the way the document was indexed everywhere — including SQLite, where FTS5 receives pre-analyzed terms.
- **Query parser** (`query.ts`): AND terms, phrases, exclusions, prefix completion of the last word.
- **Filters** (`filters.ts`): validation against the schema (undeclared fields throw), normalization, in-memory
  evaluation.
- **Highlighting** (`highlight.ts`): computed from the stored text with the analyzer, so every backend marks the same
  words (stemmed forms, completions, corrections).
- **Cursors** (`cursor.ts`): opaque base64url JSON bound to a hash of the query.
- **Merging** (`merge.ts`, `facets.ts`): k-way merge, reciprocal rank fusion, facet sums.

## memory backend

An inverted index per text field (term → [doc, tf, …]), BM25 per field × field weight, typo expansion (bounded
Damerau–Levenshtein over the sorted vocabulary, first letter fixed), prefix completion (binary search in the sorted
vocabulary), synonyms, phrase verification against the stored text, AND semantics with a coverage-weighted fallback,
and a head-field bonus (×3 exact, ×1.6 leading). A write marks the index stale; the next search rebuilds in one pass.

Snapshots are immutable gzipped JSON objects in R2 at `<name>/<version>/memory.json.gz` (documents + postings +
schema fingerprint). `openMemoryIndex` keeps one index per name and isolate and reloads when the data version
changes. Fit: size by snapshot (≤ ~5 MB gzipped) — ≈ 50k short listings or ≈ 10–20k job-posting-sized documents,
since each isolate has 128 MB (see [scaling.md](scaling.md#size-a-memory-index)).

## sqlite backend

### Tables (per index, prefixed with its name)

| Table                   | Contents                                                                                                                                                                      |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<p>_docs`              | `rid INTEGER PRIMARY KEY` (insertion order), `id TEXT UNIQUE`, `body` (stored JSON), `s_<hash>` sort columns (+ optional B-tree indexes)                                      |
| `<p>_fts`               | FTS5, `content=''`, `contentless_delete=1`, `tokenize='unicode61 remove_diacritics 0'`, `prefix='3'`: columns `t0…tn` (analyzer terms per text field) + `kw` (keyword tokens) |
| `<p>_vocab`, `<p>_vcol` | `fts5vocab` views (`row`, `col`) — term existence and document frequencies                                                                                                    |
| `<p>_terms`             | typo-candidate vocabulary keyed by (first letter, length), refreshed by `refreshTerms()`                                                                                      |
| `<p>_facets`            | whole-index facet counts, refreshed by `refreshStats()`                                                                                                                       |
| `<p>_meta`              | storage format, schema fingerprint, document count, data version                                                                                                              |

A trigger deletes a document's FTS row when the document is deleted. Upserts run three statements per chunk in one
transaction: count new ids, `INSERT … ON CONFLICT(id) DO UPDATE` into `docs`, `INSERT OR REPLACE` into the FTS table —
each binding the whole chunk as **one JSON parameter** (`json_each(?)`), which sidesteps D1's 100-parameter limit; a
value may be up to 2 MB.

**Keyword filters** are tokens in the `kw` column: `k<hash(field)>x<hash(value)>` (53-bit hashes, alphanumeric so the
tokenizer keeps them whole). A filter is part of the FTS5 MATCH expression (`kw : (… AND …)`), so filtering costs no
extra rows and needs no per-field B-tree indexes (which would cost a row written per document each). A `kall` token
in every document is the positive operand for exclusion-only queries. Range filters use the sort columns.

**Rows written per document**: 1 (docs) + 1 (id index) + 1 (FTS row) + 1 per indexed sort field — measured 5.0 on D1
with two sort indexes. FTS5 segment writes are not billed per term.

### Query plan

D1 and Durable Object SQLite bill _rows read_ as the rows each cursor yields. FTS5's `ORDER BY rank LIMIT k` yields
only k rows (it scores and sorts internally), so a relevance query is billed ≈ k rows no matter how many documents
match — but its CPU time grows with the match count (≈ 2–2.5 µs per match). A `count(*)` over a MATCH yields one row per
match. The planner is built around these two facts:

| Statement       | What                                                                                                 | Rows read                       |
| --------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------- |
| meta            | data version, document count                                                                         | ~5                              |
| window          | the `window` (default 1,000) most recent matches: count, id range, facet values in one pass          | ≈ window × (3 + facets)         |
| hits: relevance | FTS5 `ORDER BY rank` with query-time `bm25(w1, …, wn, 0)` weights, cursor condition on (rank, rowid) | ≈ limit (+ skipped for cursors) |
| hits: empty q   | `rowid` order (insertion order)                                                                      | ≈ limit                         |
| hits: sorted    | narrow: sort the window; broad: all matches joined to the sort columns (≤ `sortScanLimit`)           | window, or ≈ 4 × matches        |

- **Totals**: exact when the window holds every match; otherwise extrapolated from the window's density over the id
  range (`totalExact: false`) — accurate when matches are spread evenly over insertion order.
- **Facets**: exact within the window; scaled from it beyond (`facetsExact: false`); precomputed whole-index counts
  serve unfiltered queries.
- **Typos**: the first round trip also checks the query terms in `fts5vocab`. Only when a term is missing do two more
  round trips run: candidates from `<p>_terms` (same first letter, length ± budget) → bounded edit distance in JS →
  re-run with the correction, and a `suggestion` ("did you mean") in its surface form.
  _Why not a trigram FTS5 table for typos?_ A misspelled word shares only some trigrams with the right one, so the
  candidate query has to OR all of its trigrams (`"eng" OR "ngi" OR … "ner"`); common trigrams (`ing`, `ner`) match
  a large share of the vocabulary, and since every yielded row is billed, ranking those candidates costs thousands of
  rows per typo. Keying the vocabulary by (first letter, length ± 2) bounds the candidates to a narrow B-tree range
  (roughly 1–3% of the vocabulary) at the price of not correcting first-letter typos — the same rule the
  memory backend applies. The trigram tokenizer works on D1 and Durable Objects (verified) if you want substring
  search on a short field.
- **Partial matches**: when no document matches every word, the query is re-run with OR (`meta.fallback`).
- **Prefix**: the last word becomes `("eng" OR "eng"*)` — the exact form counts twice in BM25, so "engineer" outranks
  "engineering" while still completing.

Round trips: 1 for most queries, 2 for broad sorted queries and partial-match fallbacks, 3 for typo corrections. On a
Durable Object the whole search runs inside the object, so round trips are in-process.

### Migrations

`<p>_meta` stores a storage-format number and a schema fingerprint. Format upgrades run registered migrations.
Schema changes are diffed: new sortable fields are added in place (`ALTER TABLE` + backfill from the stored body);
weights and synonyms are query-time (no migration); text-field, filterable-field or analyzer changes need a reindex
(`onSchemaChange: 'reindex'` or `reindex()`), which re-tokenizes stored bodies in pages.

## sharded backend

`hash53(id) mod N` routes writes; searches go to every shard in parallel with a per-shard timeout. See
[sharding.md](sharding.md) for score comparability, cursors, failures and rebalancing.

## worker

`@edge-search/worker` packages the backends as a service: HTTP API with API keys, service-binding RPC, a
`SearchShard` Durable Object class (a `SqliteIndex` on the object's SQLite storage), R2 → Queue ingestion, R2 exports
and a maintenance cron. See [worker.md](worker.md).

## segments backend (not built)

For 100M+ documents, see [segments-design.md](segments-design.md).
