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

| Event                    | Rows written per document | $ per million documents |
| ------------------------ | ------------------------- | ----------------------- |
| insert (2 sort indexes)  | 5                         | $5.00                   |
| insert (no sort indexes) | 3                         | $3.00                   |
| delete                   | ≈ same as insert          | ≈ $3–5                  |

The first 50M rows written per month are included: ≈ 10M new documents per month at 5 rows each.

## Storage

≈ 1.8 KB per benchmark document (default settings) → 1.8 GB per million documents:

| Where                                    | $ per million documents per month |
| ---------------------------------------- | --------------------------------- |
| D1                                       | $1.34 (beyond 5 GB included)      |
| Durable Object SQLite                    | $0.36                             |
| R2 snapshot / export (gzip ≈ 0.3 KB/doc) | $0.005                            |

## Queries

Cost per query = Worker request + Worker CPU + rows read (+ Durable Object request and duration for DO shards).
Measured rows read per query class (`window` = 1,000, limit 20; see [benchmarks.md](benchmarks.md)):

<!-- COST-TABLE -->

**Durable Object shards** add $0.15 per million shard calls and duration while the object is active: a 128 MB object
that is busy continuously costs ≈ 0.125 GB × 2.6M s ≈ 324k GB-s ≈ $4 per month, so duration is bounded by
≈ $4 per shard-month at high query rates (and much less at low rates).

## Worked example: a job board with 5M postings

- **Storage**: 5M × 1.8 KB ≈ 9 GB → D1: (9 − 5) × $0.75 ≈ $3/month; DO SQLite: ≈ $0.80/month.
- **Ingest**: 5M × 5 rows ≈ 25M rows written once (within the 50M monthly allowance); daily churn of 200k postings
  ≈ 1M rows/day ≈ 30M/month (also within the allowance).
- **Queries**: see the 5M row of the table above, × number of shards for the per-shard window.

## Keeping costs down

- Request facets only when shown; send `prefix: false` on submitted searches.
- Keep `window` at its default unless you need exact counts for broad queries; precompute broad counts with
  `refreshStats()` (cron) instead.
- Cache GET searches at the edge (`cacheTtl`) for popular queries and empty-query landing pages.
- Use fewer sort indexes (`indexSortable: ['posted_day']`) if you rarely sort by the other fields: −1 row written per
  document each.
