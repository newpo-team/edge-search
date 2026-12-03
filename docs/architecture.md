# Architecture

edge-search runs full-text search inside Cloudflare Workers, with the index stored where Cloudflare already keeps
data: R2 (snapshots, staging, backups), D1 and Durable Object SQLite (FTS5 indexes). There is no always-on server;
an idle index costs storage only.

```
 your Worker ──► edge-search (same isolate)  or  ──► search Worker (service binding RPC / HTTP)
                    │
     ┌──────────────┼────────────────────────────┬──────────────────────────────┐
     ▼              ▼                            ▼                              ▼
  memory         sqlite (FTS5)                sharded                        segments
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

An inverted index per text field (term → [doc, tf, …]), BM25 per field × field weight, typo expansion (every
vocabulary term within the typo budget, found by walking the sorted vocabulary as an implicit trie — see
[typo candidates](#typo-candidates); a different first letter only when strictly closer than any same-first-letter
term), prefix completion (binary search in the sorted vocabulary), synonyms, phrase verification against the stored text, AND semantics with a coverage-weighted fallback,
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
| `<p>_terms`             | typo-candidate vocabulary: (first letter, length, term) → document count, refreshed by `refreshTerms()`                                                                       |
| `<p>_tkeys`             | symmetric-delete keys of those terms: (key, deletions, term), see [typo candidates](#typo-candidates)                                                                         |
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
  round trips run: the terms sharing a symmetric-delete key with the typed word (`<p>_tkeys` joined to `<p>_terms`,
  one statement per word) → bounded edit distance in JS → re-run with the correction, and a `suggestion` ("did you
  mean") in its surface form. A typo anywhere — including the first letter of a word of ≥ 5 letters — is found by
  the same lookup; a correction with the typed first letter wins ties on edits. Before the first `refreshTerms()`
  the live vocabulary is scanned instead (terms with the same first letter, bounded at 20k; then the typed second
  letter, for inserted or swapped first letters).
  _Why not a trigram FTS5 table for typos?_ A misspelled word shares only some trigrams with the right one, so the
  candidate query has to OR all of its trigrams (`"eng" OR "ngi" OR … "ner"`); common trigrams (`ing`, `ner`) match
  a large share of the vocabulary, and since every yielded row is billed, ranking those candidates costs thousands of
  rows per typo. Delete keys are exact-match B-tree lookups. The trigram tokenizer works on D1 and Durable Objects
  (verified) if you want substring search on a short field.
- **Partial matches**: when no document matches every word, the query is re-run with OR (`meta.fallback`).
- **Prefix**: the last word becomes `("eng" OR "eng"*)` — the exact form counts twice in BM25, so "engineer" outranks
  "engineering" while still completing.

Round trips: 1 for most queries, 2 for broad sorted queries and partial-match fallbacks, 3 for typo corrections. On a
Durable Object the whole search runs inside the object, so round trips are in-process.

### Typo candidates

Both backends correct a word with the same rule (`bestCorrection`): the fewest edits (insert, delete, substitute, swap
two adjacent letters; 1 edit for words of 4–7 letters, 2 from 8), then the typed first letter, then the most
documents. They differ in how they find the candidates, each with a published algorithm rather than a scan:

- **memory — trie walk** (`fuzzyTerms`, adapted from MiniSearch's `fuzzySearch`, MIT): the sorted vocabulary is an
  implicit trie. Each term reuses the edit-distance rows of the prefix it shares with the previous term; when a
  prefix's row exceeds the budget, every term with that prefix is skipped (galloping search). No structure beyond
  the sorted array the index already keeps.
- **sqlite — symmetric deletes** (SymSpell, MIT): two words within _d_ edits share a key made by deleting at most _d_
  letters from each. `refreshTerms()` stores the keys of every vocabulary term (its first 7 letters with up to 2
  deleted — up to 1 for words of ≤ 5 letters, which only meet 1-edit queries — ≈ 25 rows per term) and a lookup
  reads the typed word's keys (≤ 29) with at most its budget's deletions: exact B-tree ranges, a typo at any
  position. `refreshTerms()` is incremental (keys are written for new terms and deleted for vanished ones only).

Measured — memory, `bench/local/fuzzy-vocab.ts` (synthetic words, 400 random typos, 30% at the first letter):

| Vocabulary | Linear scan (before), avg / p95 | `fuzzyTerms`, avg / p95 | Right word among candidates, before → after |
| ---------- | ------------------------------- | ----------------------- | ------------------------------------------- |
| 10,000     | 1.8 / 5.1 ms                    | 0.7 / 1.0 ms            | 98.0% → 99.0%                               |
| 50,000     | 7.3 / 17.6 ms                   | 1.0 / 1.9 ms            | 97.5% → 99.3%                               |
| 100,000    | 14.8 / 37.9 ms                  | 2.3 / 4.5 ms            | 94.0% → 97.8%                               |
| 500,000    | 87.1 / 219 ms                   | 6.3 / 10.6 ms           | 94.3% → 97.8%                               |

sqlite on local D1 (Miniflare), `bench/local/typo-vocab.ts` (synthetic words in two documents each, 200 random
typos, 30% at the first letter; "rows read" is the whole search):

| Vocabulary | Rows read per typo search, avg (max), before → after | Round trips | p50 / p95 ms, before → after | Corrected (first letter), before → after | First `refreshTerms()`: rows written, before → after |
| ---------- | ---------------------------------------------------- | ----------- | ---------------------------- | ---------------------------------------- | ---------------------------------------------------- |
| 10,000     | 511 (2,103) → 152 (457)                              | 3.29 → 3    | 51 / 79 → 45 / 61            | 97.0% (92.0%) → 97.0% (92.0%)            | 20k → 279k                                           |
| 50,000     | 2,250 (8,600) → 297 (1,783)                          | 3.29 → 3    | 70 / 150 → 58 / 119          | 90.5% (83.7%) → 91.5% (85.7%)            | 100k → 1.4M                                          |
| 100,000    | 5,068 (21,427) → 574 (2,947)                         | 3.27 → 3    | 103 / 280 → 53 / 73          | 93.0% (86.0%) → 94.5% (92.0%)            | 200k → 2.8M                                          |

A search whose word has no correction at all read 246 / 1,232 / 2,462 rows before (the whole same-letter range) and
13 now. Later refreshes of an unchanged index write 1 row either way.

The keys cost storage and a one-time write: ≈ 25 rows (≈ 0.7 KB) per vocabulary term, 34 MB at 50k terms; an
unchanged index writes nothing on refresh.

Alternatives measured and not used (50k-term vocabulary, same typos): MiniSearch's `SearchableMap.fuzzyGet` as a
dependency — 0.6 ms, but a radix tree costs +15 MB at 50k terms (+29 MB at 100k) in a 128 MB isolate and counts a
swap as two edits (right word found for 82.5% of typos); mnemonist's in-memory SymSpell — 0.13 ms but ≈ 185 MB at 50k
terms; mnemonist's BK-tree — 25 ms (slower than the scan); fastest-levenshtein in the scan — 5× faster per pair but no
swaps. A SymSpell prefix of 5 or 6 letters (fewer keys: 15 / 20 per term) reads 4–15× more rows per lookup than 7.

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

## segments backend

Immutable index segments in R2 for 100M+ documents: B-tree term dictionary, block-max postings, narrow doc-value
columns with zone maps, numeric trie terms, deflate-raw stored blocks, tombstones, a versioned manifest pointer swapped
with a conditional put. Queries read only page-aligned byte ranges through a per-query page budget, with an isolate
LRU and the Cache API in front of R2. See [segments-design.md](segments-design.md).
