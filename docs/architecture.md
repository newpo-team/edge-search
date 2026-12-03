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
Damerau–Levenshtein over the sorted vocabulary; first-letter typos only when no same-first-letter correction exists), prefix completion (binary search in the sorted
vocabulary), synonyms, phrase verification against the stored text, AND semantics with a coverage-weighted fallback,
and a head-field bonus (×3 exact, ×1.6 leading). A write marks the index stale; the next search rebuilds in one pass.

Snapshots are immutable gzipped objects in R2 at `<name>/<version>/memory.json.gz` (documents + postings + schema
fingerprint). `openMemoryIndex` keeps one index per name and isolate and reloads when the data version changes. Fit:
size by snapshot (≤ ~5 MB gzipped) — ≈ 50k short listings or ≈ 10–20k job-posting-sized documents, since each
isolate has 128 MB (see [scaling.md](scaling.md#size-a-memory-index) and the [memory budget](#memory-budget)).

### Memory snapshots

Format v3 (current) is gzipped NDJSON, written and read as a stream:

```text
{"v":3,"backend":"memory","name":"jobs","version":"42","fingerprint":"…","nextSeq":20001,"docs":20000,"fields":["title",…]}
{"s":1,"h":"senior data engineer","n":[3,2,41],"d":{…document…}}      one line per document, in index order
…
{"p":0,"t":[["data",[0,1,7,2,…]],["engineer",[0,1,…]],…]}             posting chunks: field index, ≤ ~50k numbers each
…
{"end":true,"docs":20000,"chunks":311}                                trailer: a truncated object is rejected
```

- **Save** (`MemoryIndex.snapshot()`): `snapshotLines()` serializes lazily, `ndjsonStream` → `gzipStream` →
  `putStream`, which uploads 8 MiB multipart parts (R2 `put` needs a known length; parts must be equal-sized and
  ≥ 5 MiB). Beyond the index itself, at most one part plus one ~64 KB text batch exists.
- **Load** (`loadIndex` / `MemoryIndex.fromStream`): R2 `body` → `gunzipStream` → `readLines`, each line parsed and
  folded straight into the index structures (posting arrays are adopted, not copied). Beyond the index, one line
  exists at a time.
- **Compatibility**: v2 snapshots (one JSON object — the first line starts with `{"v":2`) are still read, buffered as
  before; an unknown version, another schema fingerprint or a corrupt / truncated object throws and
  `openMemoryIndex` rebuilds from the source (and writes a v3 snapshot). During a rolling deploy an older isolate
  meets a v3 snapshot as "corrupt" and rebuilds it as v2; the next new isolate reads either.

## Memory budget

A Worker isolate has **128 MB** for everything it holds (JavaScript heap and array buffers). edge-search keeps every
I/O path streaming so the transient cost of an operation is bounded by a constant, not by the data:

| Path                                  | Holds at most (beyond its result)                                              |
| ------------------------------------- | ------------------------------------------------------------------------------ |
| memory snapshot load (v3)             | one NDJSON line (≤ one document or ~50k posting numbers)                       |
| memory snapshot save (v3)             | one 8 MiB upload part + ~64 KB of text                                         |
| memory source load (`loadSource`)     | one line per object (the documents are the result)                             |
| R2 → index ingestion (`ingestObject`) | one upsert batch: 2,000 documents or ~4 MB of JSON                             |
| export to R2 (`exportIndex`)          | one export page (1,000 documents) + one 8 MiB part                             |
| HTTP request bodies                   | `maxBodyBytes` (default 10 MiB), enforced on the bytes read                    |
| sqlite `upsert`                       | the call's documents + one round trip of JSON (`chunksPerTrip` × `batchBytes`) |
| sqlite `refreshStats`                 | one entry per distinct facet value (exact whole-index counts need them)        |

Measured with `bench/local/memory-peak.ts` (smallest V8 heap each operation completes under, generated job
postings, Node 22):

| Job postings | Snapshot (gzip) | Index after load | Load, v2 → v3                    | Save, v2 → v3   |
| ------------ | --------------- | ---------------- | -------------------------------- | --------------- |
| 10,000       | 2.4 MB          | 28 MB            | 52 MB (+16 MB buffers) → 42 MB   | 54 MB → 38 MB   |
| 20,000       | 4.9 MB          | 56 MB            | 94 MB → 64 MB                    | 94 MB → 68 MB   |
| 40,000       | 10.3 MB         | 108 MB           | 173 MB (+67 MB buffers) → 116 MB | 175 MB → 122 MB |

"Buffers" are the compressed and decompressed bytes a v2 load also holds outside the V8 heap (a Workers isolate
counts them; `--max-old-space-size` does not), so the real v2 peak is higher still. v3's transient cost is a few MB
over the index (heap granularity dominates at small sizes): a 40k-posting index now loads in a 128 MB isolate, where
v2 needed ~240 MB. `bench/test/memory-peak.test.ts` guards it: at 20k postings, v3 load and save complete under an
80 MB heap and v2 runs out of memory.

The buffered helpers (`gzip`, `gunzip`, `gunzipText`, `readBounded`) remain for small, bounded data only (pointer
objects, manifests, request bodies under the limit, tests).

## sqlite backend

### Tables (per index, prefixed with its name)

| Table                   | Contents                                                                                                                                                                      |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<p>_docs`              | `rid INTEGER PRIMARY KEY` (insertion order), `id TEXT UNIQUE`, `body` (stored JSON), `s_<hash>` sort columns (+ optional B-tree indexes)                                      |
| `<p>_fts`               | FTS5, `content=''`, `contentless_delete=1`, `tokenize='unicode61 remove_diacritics 0'`, `prefix='3'`: columns `t0…tn` (analyzer terms per text field) + `kw` (keyword tokens) |
| `<p>_vocab`, `<p>_vcol` | `fts5vocab` views (`row`, `col`) — term existence and document frequencies                                                                                                    |
| `<p>_terms`             | typo-candidate vocabulary keyed by (first letter, length) and (second letter, length), refreshed by `refreshTerms()`                                                          |
| `<p>_facets`            | whole-index facet counts, refreshed by `refreshStats()`                                                                                                                       |
| `<p>_meta`              | storage format, schema fingerprint, document count, data version, rowid density histogram (`refreshStats()`)                                                                  |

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

| Statement                    | What                                                                                                 | Rows read                       |
| ---------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------- |
| meta                         | data version, document count                                                                         | ~5                              |
| window                       | the `window` (default 1,000) most recent matches: count, id range, facet values in one pass          | ≈ window × (3 + facets)         |
| window per disjunctive facet | same, under the filters minus that facet's own (only with `disjunctiveFacets`)                       | ≈ window × 4 each               |
| hits: relevance              | FTS5 `ORDER BY rank` with query-time `bm25(w1, …, wn, 0)` weights, cursor condition on (rank, rowid) | ≈ limit (+ skipped for cursors) |
| hits: empty q                | `rowid` order (insertion order)                                                                      | ≈ limit                         |
| hits: sorted                 | narrow: sort the window; broad: all matches joined to the sort columns (≤ `sortScanLimit`)           | window, or ≈ 4 × matches        |

- **Totals**: exact when the window holds every match; otherwise extrapolated (`totalExact: false`): the window's
  matches are the same share of all documents as of the documents whose rowids it spans. Deletes leave gaps in the
  rowids, so the documents spanned come from a rowid → document-count histogram (256 buckets in `<p>_meta`, written by
  `refreshStats()` in its existing pass; documents inserted since count one per new rowid). Each isolate reads the
  histogram once per refresh, in a branch of the window statement that only a broad query takes, so a search reads no
  extra rows once it is cached (+1 row on that one search). Until the first `refreshStats()` the rowids are assumed
  evenly filled. Accurate when matches are spread evenly over insertion order.
- **Facets**: exact within the window; scaled from it beyond (`facetsExact: false`); precomputed whole-index counts
  serve unfiltered queries.
- **Typos**: the first round trip also checks the query terms in `fts5vocab`. Only when a term is missing do two more
  round trips run: candidates from `<p>_terms` (same first letter, length ± budget) → bounded edit distance in JS →
  re-run with the correction, and a `suggestion` ("did you mean") in its surface form.
  _Why not a trigram FTS5 table for typos?_ A misspelled word shares only some trigrams with the right one, so the
  candidate query has to OR all of its trigrams (`"eng" OR "ngi" OR … "ner"`); common trigrams (`ing`, `ner`) match
  a large share of the vocabulary, and since every yielded row is billed, ranking those candidates costs thousands of
  rows per typo. Keying the vocabulary by (first letter, length ± 2) bounds the candidates to a narrow B-tree range
  (roughly 1–3% of the vocabulary).
- **Typos in the first letter** (words of ≥ 5 letters): only when the same-first-letter candidates give no
  correction, one more round trip reads a second key: terms whose _second_ letter is the typed second letter
  (`xoftware` → software) or the typed first letter (`oftware`), and terms whose first letter is the typed second
  letter (`osftware`, `xsoftware`). Those are B-tree ranges too (an index on `(lead2, len, df)`), each capped at
  20,000 rows; same-first-letter candidates win ties on edits. Measured on D1 at 50k documents: +350–900 rows read
  and +1 round trip (≈ +20–30 ms locally) for those queries only; other queries cost exactly what they did. Without
  `refreshTerms()` only swaps and insertions are found (`fts5vocab` is ordered by term, so the second-letter key
  needs the table). The trigram tokenizer works on D1 and Durable Objects (verified) if you want substring
  search on a short field.
- **Partial matches**: when no document matches every word, the query is re-run with OR (`meta.fallback`).
- **Prefix**: the last word becomes `("eng" OR "eng"*)` — the exact form counts twice in BM25, so "engineer" outranks
  "engineering" while still completing.

Round trips: 1 for most queries, 2 for broad sorted queries and partial-match fallbacks, 3 for typo corrections (4 for
a typo in the first letter). On a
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
