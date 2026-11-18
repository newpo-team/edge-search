# Design: R2 segment backend (100M+ documents) — not built

Status: design only. Build when a deployment outgrows ~32 sqlite shards (≈ 100M documents of 1–2 KB) or needs a
cold archive searchable at object-storage prices.

## Why

Sharded SQLite scales storage linearly, but every query visits every shard, and FTS5 scores every match on each.
At 100M+ documents the cost per query (rows read × shards) and the fan-out dominate. Object storage is ~50× cheaper
than D1 per GB ($0.015 vs $0.75 per GB-month) and R2 has no egress fees; an immutable, query-optimized index layout
lets a Worker read only the few kilobytes a query needs.

## Layout

```
<index>/manifest.json                 → current generation, list of segments, schema fingerprint
<index>/seg/<id>/meta.json            → doc count, id range, field stats (N, avg length per field)
<index>/seg/<id>/dict/<prefix>.bin    → term dictionary split by 2–3 letter prefix (≈ 16–64 KB each):
                                         term → (df, postings offset/length, skip list)
<index>/seg/<id>/post.bin             → posting lists: delta-encoded doc numbers + tf, block-compressed
                                         (128-doc blocks with max-score per block for block-max WAND)
<index>/seg/<id>/stored/<block>.bin   → stored fields, 256 docs per block, gzip
<index>/seg/<id>/facets.bin           → per-field value dictionary + doc → value ids (bit-packed)
<index>/seg/<id>/deletes.bin          → tombstone bitmap (roaring)
```

Pagefind uses the same "dictionary split by prefix, fetched on demand" idea for static sites; Lucene's segment
model supplies merges, tombstones and block-max scoring.

## Query path (in a Worker)

1. Load the manifest (Cache API, a few seconds TTL; isolate memory).
2. For each query term: fetch the dictionary chunk for its prefix (cached), look up postings ranges, then range-read
   only the needed posting blocks from `post.bin` (`R2.get` with `range`).
3. Block-max WAND / MaxScore over the posting iterators for top-k without scoring every match; global IDF from
   segment metadata (exact, unlike per-shard BM25).
4. Fetch stored-field blocks for the top k; facets from `facets.bin` for the candidate set (or precomputed for broad
   queries).

Expected cost per query: a handful of R2 Class B reads ($0.36 per million) mostly served from the Cache API, plus
Worker CPU; independent of corpus size except through posting-list lengths.

## Write path

- A Durable Object holds the write-ahead log (recent upserts/deletes in its SQLite, searchable immediately with the
  sqlite backend) — queries merge "WAL results" with segment results.
- A compaction job (Queue consumer / cron) turns the WAL into a new immutable segment and merges small segments
  (tiered merge policy), then atomically swaps the manifest generation. Old generations are deleted after a grace
  period (R2 lifecycle rule).
- Deletes and updates mark tombstones in the owning segment's `deletes.bin` (rewritten small object) until merged.

## Open questions

- Range-read latency from R2 for cold blocks (needs measurement; mitigated by Cache API and prefetching dictionary
  chunks for the last word while typing).
- Typo tolerance: a per-segment FST or trigram index over the dictionary vs. reusing the vocabulary table approach.
- CPU budget for decoding posting blocks in JS/WASM within the Worker CPU limit.
