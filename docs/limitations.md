# Limitations

Known limits and trade-offs, by backend. Most are deliberate — each one keeps cost per query bounded.

## All backends

- **Language support**: one analyzer per index. Stop words and stemming are English (light plural folding by default,
  so `running` ≠ `run`; `stemming: 'porter'` conflates them, at a relevance cost on our judged sets). Other languages work with `stopWords: false, stemming: false`; scripts
  without spaces are segmented with `Intl.Segmenter` (dictionary quality varies; `cjk: 'bigrams'` trades index size for
  recall). Words like `C++`, `C#`, `.NET` lose their symbols (`c`, `net`) — add synonyms or a normalized keyword field.
- **Typos**: ≤ 2 edits (1 for words of 4–7 letters); words under 4 letters are never corrected. A typo in the first
  letter is corrected only in words of ≥ 5 letters, and a correction with the typed first letter wins ties on edits.
  "Did you mean" is built from index terms: with `stemming: 'porter'` it can show a stem (`engin`), and typo budgets
  apply to stems.
- **Synonyms**: single-word ↔ single-word, applied at query time.
- **Phrases** in arrays: array values are joined, so a phrase can match across two adjacent values.
- **Sorting** compares strings by code unit (case-sensitive); store a lower-cased copy for case-insensitive order.
- **Disjunctive facets** on the sqlite backend cost one more window per disjunctive facet with an active filter (see
  api.md); their counts are window estimates like every other facet beyond `window` matches.
- **Geo**: one point per document; distances use the equirectangular approximation (see ranking.md).

## memory

- Everything in isolate memory (128 MB per isolate): size by snapshot, ≤ ~5 MB gzipped (≈ 10–20k job postings).
  Snapshot loads and saves stream (format v3), so the index itself is the budget, not ~2× it; the source documents
  are held while a snapshot is rebuilt from them. See [architecture.md](architecture.md#memory-budget).
- A v2 snapshot (written by 0.2 and earlier) is still loaded the old, buffered way until it is rewritten (next version).
- Typo expansion walks the sorted vocabulary (an implicit trie): ≈ 1 ms per misspelled word at 50k terms, ≈ 6 ms at
  500k.
- Writes rebuild the whole index on the next search — batch them; publish by bumping the data version.

## sqlite (D1 / Durable Object)

- **10 GB per database / object.** The benchmark job posting (≈ 920 B of JSON) takes ≈ 1.8 KB with the default
  prefix index — ≈ 5.5M documents at the limit. Use `stored` to keep long fields out of the body when you don't need
  them returned or highlighted, `prefixIndex: false` to save ≈ 18%, or shard.
- **Relevance latency grows with the match count**: FTS5 scores every match (≈ 2 µs each). Broad queries on a
  multi-million-document shard take hundreds of milliseconds; shard, or set `rankWindow` (broad queries then rank only
  the most recent N documents; refresh its boundary with `refreshStats()` / `refreshRankWindow()`).
- **Approximate counts beyond the window**: `total` is extrapolated and facet counts are scaled when a query matches
  more than `window` documents (flags `totalExact` / `facetsExact`). Raise `window` for exactness at a cost in rows
  read. The extrapolation counts documents with the histogram from the last `refreshStats()`; before the first refresh
  (or the first broad search after it, per isolate) it assumes rowids without gaps, which overestimates totals on
  shards where deletes left gaps (1.5× on a test shard with a third of its rowids empty). It also assumes a query's
  matches are spread evenly over insertion order: a term that only recent documents carry is overestimated.
- **Sorted broad queries**: exact up to `sortScanLimit` matches, sorted within the window beyond it
  (`meta.sortExact: false`). With a B-tree index on the first sort key (`indexSortable`), the index is walked and
  stops once the page is complete (rows read ≈ matches + a few thousand index entries); otherwise every match is
  sorted (rows read ≈ 3–4 × matches, per shard).
- **No head-field bonus** (exact name match) as in the memory backend; FTS5 BM25 uses whole-row length
  normalization. Relevance on the judged set is on par with the memory backend (see relevance.md).
- **Prefixes shorter than `minPrefixLength` (3)** match whole words only.
- **Boosts re-score the top `depth` BM25 candidates** (default 200 per shard): a weak text match far down the BM25
  list cannot be lifted by a boost.
- **Keyword filter tokens are 53-bit hashes**: a collision between two values of the same field is possible in
  theory (≈ 10⁻⁶ for 100k distinct values).
- **Collapse is window-limited**: groups come from the first `collapse.depth` matches (≤ 5,000) in result order;
  beyond that, counts and totals are lower bounds (`collapseExact: false`).
- **Typo correction needs `refreshTerms()`** for best results (otherwise it scans the live vocabulary, bounded at 20k
  terms per letter, and cannot correct a substituted or dropped first letter); new words are corrected after the next
  refresh. The delete keys cost ≈ 25 rows written per new vocabulary term (once; unchanged terms write nothing) and
  ≈ 0.7 KB of storage per term (34 MB at 50k terms; the vocabulary table itself is ≈ 23 B per term). A first refresh
  of a large vocabulary takes a while (50k terms: ≈ 1 minute on local D1); it is resumable — terms already keyed are
  skipped by the next call.
- **D1 limits** apply per statement: 30 s, 2 MB per bound value, 100 KB of SQL. The backend's write chunks and
  maintenance jobs are sized for them.

## sharded

- Page × limit ≤ 1000 (use cursors to go deeper). Collapsed results page by group count, ≤ 1,000 groups deep, and
  each page re-reads the earlier groups on every shard.
- Scores use per-shard statistics (see sharding.md). Ties are broken by shard, not insertion order.
- Changing the number of shards needs a backfill (doubling moves half of each shard).

## moving shards

- The copy rebuilds documents from their stored bodies: a schema whose `stored` leaves out indexed fields can't be
  moved this way (re-ingest from the source data).
- `verify` while writes continue can report differences that a second reconcile + verify clears; it compares the
  stored bodies, not the FTS rows (the target's are rebuilt from the bodies with the same analyzer).
- Resharding with these tools supports N → k × N. In-place resharding double-counts moved documents between the
  read switch and the end of the prune; shrinking goes through export + ingest.
- Documents written to the target during the copy (dual writes on first) get rowids before older documents copied
  later; copy first, then dual, keeps the order exact.

## worker

- Memory indexes are read-only through the API (rebuilt from their R2 source).
- Request bodies ≤ `maxBodyBytes` (default 10 MiB); larger loads go through R2 + `/ingest`, which streams. NDJSON
  lines (documents) ≤ 16 Mi characters.
- Service-binding RPC arguments are structured-cloned whole (Workers caps an RPC message at 32 MiB); send large
  loads through R2 as well.
- `refreshStats()` holds one counter per distinct facet value; a facet over millions of distinct values (ids, URLs)
  costs memory proportional to them — facet on bounded fields.
- Shard moves (`move`) are for `d1` indexes; Durable Object shards move through `/export` + `/ingest`.
- Rate limits are Cloudflare's Rate Limiting binding: per location, eventually consistent, 10 or 60 s periods —
  approximate abuse protection, not exact quotas. Anonymous limits key on the client IP.
