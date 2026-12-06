# Cost guide

What a search index costs on Cloudflare, from list prices (checked on Cloudflare's pricing pages, 2026-11-18) and
measured row counts. Workers Paid ($5/month minimum) includes large monthly allowances, so small and medium indexes
often cost nothing beyond the plan.

## Prices used

| Item                       | Price beyond included                   | Included per month (Workers Paid) |
| -------------------------- | --------------------------------------- | --------------------------------- |
| D1 rows read               | $0.001 / million                        | 25 billion                        |
| D1 rows written            | $1.00 / million                         | 50 million                        |
| D1 storage                 | $0.75 / GB-month                        | 5 GB                              |
| Durable Object SQLite rows | same as D1                              | separate 25 B read / 50 M written |
| Durable Object storage     | $0.20 / GB-month                        | 5 GB-month                        |
| Durable Object requests    | $0.15 / million                         | 1 million                         |
| Durable Object duration    | $12.50 / million GB-s                   | 400,000 GB-s                      |
| Workers requests           | $0.30 / million                         | 10 million                        |
| Workers CPU                | $0.02 / million CPU-ms                  | 30 million CPU-ms                 |
| R2 storage / Class A / B   | $0.015 / GB-month, $4.50 / M, $0.36 / M | 10 GB-month, 1 M, 10 M            |
| Queues                     | $0.40 / million operations (64 KB each) | 1 million                         |

D1 and Durable Object SQLite bill **rows read** as the rows each cursor yields (FTS5 `ORDER BY rank LIMIT k` yields
≈ k rows however many documents match; a count over a MATCH yields one row per match) and **rows written** per row
changed, including index rows. Row size doesn't matter.

## Writes

Measured on D1: **5.0 rows written per new document** with two indexed sort fields = 1 (document) + 1 (id index) +
1 (FTS row) + 2 (sort indexes); 3.0 without sort indexes. FTS5's segment writes are not billed per term.

| Event                                | Rows written per document (measured) | $ per million documents |
| ------------------------------------ | ------------------------------------ | ----------------------- |
| insert (2 indexed sort fields)       | 5.0                                  | $5.00                   |
| insert (no sort indexes)             | 3 (derived: 5 − 2)                   | $3.00                   |
| update (re-upsert of an existing id) | 4.0                                  | $4.00                   |
| delete                               | 2.0                                  | $2.00                   |

The first 50M rows written per month are included: ≈ 10M new documents per month at 5 rows each.

## Storage

≈ 1.8 KB per benchmark document (default settings) → 1.8 GB per million documents:

| Where                                    | $ per million documents per month |
| ---------------------------------------- | --------------------------------- |
| D1                                       | $1.34 (beyond 5 GB included)      |
| Durable Object SQLite                    | $0.36                             |
| R2 snapshot / export (gzip ≈ 0.3 KB/doc) | $0.005                            |
| R2 segments v1 index (0.41 KB/doc)       | $0.006                            |
| R2 segments v2 index (0.21 KB/doc)       | $0.003                            |

## Queries

Cost per query = Worker request + Worker CPU + rows read (+ Durable Object request and duration for DO shards).
Measured rows read per query class (`window` = 1,000, limit 20; see [benchmarks.md](benchmarks.md)):

| Query class (66-query suite) | Rows read, 1 shard (100k / 1M / 5M) | $ / 1M queries, 1 shard | Rows read, 5M on 4 shards | $ / 1M, 4 shards |
| ---------------------------- | ----------------------------------- | ----------------------- | ------------------------- | ---------------- |
| keyword                      | 848 / 1,036 / 1,072                 | $1.18–1.40              | 4,238                     | $4.57            |
| typeahead (prefix)           | 1,041 / 1,041 / 1,041               | $1.37                   | 4,165                     | $4.50            |
| filtered                     | 999 / 1,331 / 1,363                 | $1.33–1.69              | 5,312                     | $5.64            |
| faceted (3 facets)           | 8,051 / 8,846 / 9,122               | $8.38–9.45              | 35,998                    | $36.33           |
| typo                         | 1,278 / 1,731 / 1,820               | $1.61–2.15              | 7,054                     | $7.38            |
| sorted                       | 13,962 / 18,189 / 6,742             | $7–19                   | 86,162                    | $86.49           |
| browse (empty query)         | 13,898 / 3,415 / 3,415              | $3.75–14.23             | 13,661                    | $13.99           |

Cost per query = $0.30/M Workers requests + 1.5 ms CPU ($0.03/M) + rows read × $0.001/M. Rows read do not grow
with the corpus: they are bounded by the window (1,000 matches per shard), the page and the facet count — and by
`sortScanLimit` for exact sorts (≈ 4 rows per match). With 25 billion rows read included per month, a deployment
answering 10M keyword queries a month on 4 shards reads ≈ 42 billion rows: ≈ $17 beyond the allowance.

**Durable Object shards** add $0.15 per million shard calls and duration while the object is active: a 128 MB object
that is busy continuously costs ≈ 0.125 GB × 2.6M s ≈ 324k GB-s ≈ $4 per month, so duration is bounded by
≈ $4 per shard-month at high query rates (and much less at low rates).

## Segments Format v2 (R2 & CDN)

Format v2 (`SegmentsV2Index` and `openCdnSearchIndex`) dramatically reduces storage (`206 B/doc` on 198,646 real job
postings — 4.3× smaller than D1), incremental write ops (`3` R2 Class A ops per churn batch vs `32` in v1 and `4.67` D1
rows written/upsert), Worker CPU (`2.80 ms` p50 / `5.65 ms` avg Zipf vs `26.7 ms` / `46.3 ms` in v1), and R2 Class B
reads (`0.21` GETs/query at `99.2%` Zipf hit rate; `95.16%` CDN PoP hit rate in Zero-Worker browser mode).

### Included allowances vs zero-free-tier list prices

- **With Workers Paid ($5/month) allowances** (10M Worker requests, 30M CPU-ms, 10 GB-month R2 storage, 1M R2 Class A,
  10M R2 Class B per month): a 1.14M-doc Format v2 index (~235 MB in R2) serving 540k–5M queries/month pays **$0
  incremental** beyond the $5/month plan.
- **At zero-free-tier list prices** (every single operation billed from op #1, no free-tier credit deducted — the
  honest marginal cost at scale), projected from our 198,646-doc real job-board measurements (`bench/visajobs/`) to
  1.14M documents:

| Cost View & Configuration                                                    | 540k q/mo               | 10M q/mo                  | 100M q/mo                  | Ratio vs D1 2-shard                            |
| ---------------------------------------------------------------------------- | ----------------------- | ------------------------- | -------------------------- | ---------------------------------------------- |
| **Baseline A: D1 2-shard (measured)**                                        | $16.63/mo ($30.80/M)    | $114.90/mo ($11.49/M)     | ~$1,040/mo (~$10.40/M)     | 1× (baseline)                                  |
| **Baseline B: Segments v1 Worker-Embedded (Zipf)**                           | $3.44/mo                | $58.72/mo ($5.87/M)       | ~$584/mo (~$5.84/M)        | 2×–4.8×                                        |
| **View A: V2 Worker-Embedded (Zipf)**                                        | **$0.296/mo** ($0.55/M) | **$3.97/mo** ($0.397/M)   | **$38.92/mo** ($0.389/M)   | **56×** @ 540k · **29×** @ 10M                 |
| **View B: V2 Standalone Worker HTTP** _(incl. $0.30/1M CF request floor)_    | $0.458/mo ($0.85/M)     | **$6.97/mo** ($0.697/M)   | **$68.92/mo** ($0.689/M)   | **17×** @ 10M _(req floor)_                    |
| **View C: Zero-Worker CDN — Daily compaction, 64K / 256K, Tiered (8 PoPs)**  | **$0.414 / $0.181/mo**  | **$0.041 / $0.018 / 1M**  | **$0.0041 / $0.0018 / 1M** | **278×–635×** @ 10M · **2,500×–5,700×** @ 100M |
| **View C: Zero-Worker CDN — Weekly compaction, 64K / 256K, Tiered (8 PoPs)** | **$0.100 / $0.066/mo**  | **$0.010 / $0.0066 / 1M** | **$0.0010 / $0.0007 / 1M** | **166×–251×** @ 540k · **1,149×–1,740×** @ 10M |
| **View C: Zero-Worker CDN — Weekly compaction, 256K, 50 PoPs (no Tiered)**   | **$0.212/mo**           | **$0.021 / 1M**           | **$0.0021 / 1M**           | **78×** @ 540k · **542×** @ 10M                |

**Key architectural cost takeaways:**

1. **Standalone Worker floor**: any search endpoint served through its own Cloudflare Worker pays an irreducible
   **$0.30 / 1M requests** Cloudflare Workers request fee (View B), capping standalone Worker cost reductions at ~17×–35×
   vs D1. Embedding `SegmentsV2Index` inside an existing Worker (View A) removes the extra request fee (`$0.397/1M` at
   10M/mo, 29×–56× cheaper than D1).
2. **Zero-Worker CDN breaks the Worker request floor**: serving immutable, page-aligned 64 KiB / 256 KiB Format v2
   chunks directly from an R2 Custom Domain via `openCdnSearchIndex` moves query execution to the client and turns
   Cloudflare's CDN PoPs into the read cache. R2 egress is $0, so cost is bounded strictly by worst-case immutable chunk
   PoP fills after each compaction (weekly base compaction + compact hourly/15-min deltas cuts marginal cost past
   **1,000× cheaper than D1** at ≥ 10M queries/month).
3. **Auxiliary DB & write savings**: `computeRollups` computes 1D/ND group-by and rolling time-window analytics over
   columnar segments with **0 D1 ops** (33.6 ms over 198.6k docs), and `BlobPackWriter` packs variable-size auxiliary
   payloads (e.g. HTML descriptions) into immutable compressed blocks (**7.28× compression**, **512× fewer R2 Class A
   PUTs**).

## Segments backend v1 (R2)

Prices checked on developers.cloudflare.com on 2026-12-03: R2 Standard storage $0.015 / GB-month (10 GB-month
included), Class A $4.50 / million (writes, lists, multipart parts; 1M included), Class B $0.36 / million (reads; 10M
included), no egress fees; Workers $0.30 / million requests and $0.02 / million CPU-ms beyond 10M requests and 30M
CPU-ms; subrequests and the Cache API are not billed separately.

**Storage**: 413 bytes per benchmark posting → 41 GB for 100M documents ≈ **$0.62 / month** (D1 would need ~180 GB
over ~20 databases ≈ $130 / month). Old generations live until `gc()` (default grace 1 h).

**Writes**: an offline bulk load is a handful of multipart uploads (one Class A op per 8–32 MiB part): 100M documents
≈ 1,500 Class A ops ≈ $0.01, plus the build's CPU (≈ 9–10k documents/s per vCPU-pair container; 100M ≈ 6 container-
hours ≈ $0.70 on a batch CPU service). An `upsert` call writes one small segment (~12 objects) + tombstone objects +
a manifest + the pointer.

**Queries** (measured, see [benchmarks.md](benchmarks.md#segments-backend-r2)): cost = request + Worker CPU + R2 reads.
Cold queries read tens to hundreds of objects (dictionary, posting heads and blocks, doc-value columns, stored blocks);
warm queries are served by the isolate LRU and the Cache API and cost request + CPU only. CPU is the steady-state cost:
broad queries decode and score postings in the Worker.

| Index (benchmark corpus)           | R2 reads per cold query | $ / 1M cold queries | $ / 1M warm queries | CPU p50 per query |
| ---------------------------------- | ----------------------- | ------------------- | ------------------- | ----------------- |
| 10M, 10 segments of 1M             | 178                     | $76                 | $9                  | 0.44–0.58 s       |
| 10M, 1 segment                     | 67                      | $32                 | $6                  | 0.29–0.37 s       |
| 100M, 10 segments, `rankWindow` 5M | 140                     | $57                 | $3                  | 0.16–0.33 s       |

$ per query = $0.30/M request + CPU-ms × $0.02/M + R2 reads × $0.36/M, at list prices beyond the included allowances
(10M requests, 30M CPU-ms and 10M Class B reads per month are included). A cold query is one whose pages are in
neither the isolate LRU nor the Cache API; real traffic repeats dictionary pages, skip data and columns, so the mix sits
between the two columns.

**Worked example — 100M job postings, 10M searches / month, half of them cold**: storage $0.62; R2 reads 5M × 140 =
700M Class B ≈ $248; CPU ≈ 10M × 0.25 s = 2.5B CPU-ms ≈ $50; requests ≈ $3 → ≈ $300 / month. The same traffic on
sharded sqlite (≈ 20 D1 databases) costs ≈ $130 storage + rows read ($5–21 per million queries ≈ $50–210). Segments
pay off when storage dominates (huge, rarely-searched or archive indexes) or when the cache hit rate is high.

## Worked example: a job board with 5M postings

- **Storage**: 5M × 1.8 KB ≈ 9 GB → D1: (9 − 5) × $0.75 ≈ $3/month; DO SQLite: ≈ $0.80/month.
- **Ingest**: 5M × 5 rows ≈ 25M rows written once (within the 50M monthly allowance); daily churn of 200k postings
  ≈ 1M rows/day ≈ 30M/month (also within the allowance).
- **Queries** on 4 shards: keyword ≈ 4.2k rows, faceted ≈ 36k rows → 10M queries/month (70% keyword, 30% faceted)
  ≈ 137 billion rows read ≈ $112/month beyond the included 25 billion; fewer facets or a smaller `window` cut this
  proportionally. Latency with 4 shards and `rankWindow` 250k: p50 ≈ 70 ms, p95 ≈ 230 ms (server, estimated).

## Hybrid search

Hybrid indexes ([hybrid.md](hybrid.md)) add Vectorize and Workers AI. Computed from list prices, not yet measured on
Vectorize (prices checked 2026-12-03; Workers Paid
includes 50M queried + 10M stored vector dimensions per month and 10,000 Workers AI neurons per day):

| Item                         | Price beyond included                                                                               | 768-dimension vectors                                                    |
| ---------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Vectorize queried dimensions | $0.01 / million                                                                                     | ≈ $0.0077 per 1,000 queries                                              |
| Vectorize stored vectors     | each stored vector also counts as queried dimensions once a month, + $0.05 / 100M stored dimensions | ≈ $8.06 per 1M vectors per month                                         |
| Workers AI embeddings        | bge-base-en-v1.5 $0.067 / M tokens; embeddinggemma-2 $0.0017 / M tokens                             | queries ≤ $0.0013 per 1,000; documents ≈ $4 per 1M clips once (bge-base) |

A hybrid query therefore adds about $0.009 per 1,000 queries to the keyword cost; the stored vectors (≈ $8 per
million per month at 768 dimensions) usually dominate. Fewer dimensions (bge-small: 384) halve both.

## Keeping costs down

- Request facets only when shown; send `prefix: false` on submitted searches.
- Keep `window` at its default unless you need exact counts for broad queries; precompute broad counts with
  `refreshStats()` (cron) instead.
- Cache GET searches at the edge (`cacheTtl`) for popular queries and empty-query landing pages.
- Use fewer sort indexes (`indexSortable: ['posted_day']`) if you rarely sort by the other fields: −1 row written per
  document each.
