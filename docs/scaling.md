# Scaling guide

Which backend when, how big a shard should be, and the knobs that trade exactness for cost and latency. Numbers come
from [benchmarks.md](benchmarks.md) (synthetic job postings, ≈ 920 B of JSON each).

## Pick a backend

| Corpus                                                                 | Use                                    | Why                                                                     |
| ---------------------------------------------------------------------- | -------------------------------------- | ----------------------------------------------------------------------- |
| snapshot ≤ ~5 MB gzipped (≈ 50k short listings, ≈ 10–20k job postings) | `memory` + R2 snapshot                 | 1–10 ms searches, no per-query storage cost; rebuild on writes          |
| ≤ ~1M documents, steady writes                                         | `sqlite` on one D1 database            | immediate consistency, ~30–110 ms p50, ≈ 1k rows read per keyword query |
| 1M – 3M documents                                                      | `sqlite`, or `sharded` with 2 shards   | one database still fits; shard when broad queries get slow              |
| 3M – 100M documents                                                    | `sharded` (power-of-two N)             | 10 GB per shard; latency ≈ the slowest shard                            |
| many small tenants                                                     | `sqlite` per tenant in Durable Objects | one object per tenant, storage $0.20/GB-month                           |
| 100M+, or large indexes searched rarely / read-mostly                  | `segments` in R2                       | storage ~50× cheaper than D1, no shard fan-out; see the decision guide  |

## Size a memory index

Measured with the benchmark job postings (≈ 920 B each, `bench/local/memory-sizing.ts`, Node 22):

| Documents | Snapshot (gzip) | Load from snapshot | Heap     | Query p50 / p95 |
| --------- | --------------- | ------------------ | -------- | --------------- |
| 10,000    | 2.5 MB          | 0.23 s             | ~100 MB  | 1.9 / 12 ms     |
| 25,000    | 6.6 MB          | 0.65 s             | ~240 MB¹ | 6.0 / 25 ms     |
| 50,000    | 13.5 MB         | 1.1 s              | ~490 MB¹ | 9.1 / 36 ms     |

¹ Cumulative heap of the measuring process (several indexes alive) — an upper bound. A Worker isolate has 128 MB, so
for documents this large the memory backend fits ≈ 10–20k; short directory listings (≈ 200 B) fit ≈ 50k. Size by
snapshot: keep it ≤ ~5 MB gzipped, and keep long fields out of the text fields you index in memory if you can.

## Size a shard

**Capacity.** Bytes per document ≈ stored JSON + FTS index + small overheads. Measured for the benchmark document:

| Configuration                                 | Bytes / document | Documents in 10 GB |
| --------------------------------------------- | ---------------- | ------------------ |
| prefix index `[2, 3]` + 2 sort indexes        | 2,083            | 4.8M               |
| prefix index `[3]` (default) + 2 sort indexes | 1,781            | 5.6M               |
| no prefix index + 2 sort indexes              | 1,454            | 6.9M               |
| no prefix index, no sort indexes              | 1,432            | 7.0M               |

The stored body is ~1 KB of it: keeping long fields out of `stored` (when you don't need them returned or
highlighted) shrinks shards the most. Keep shards under ~60–70% of the limit to leave room for growth.

**Latency.** Relevance ranking scores every match of a query (FTS5 `ORDER BY rank`), ≈ 2–2.5 µs per match. Rough
server time for a broad query on one shard ≈ 15 ms + 2.4 µs × matches (measured: 1M matches on a 5M shard ≈ 2.4 s). Splitting into N shards divides matches per
shard by N and runs shards in parallel. Narrow queries (≲ 10k matches) stay in the tens of milliseconds at any size.

Measured (local workerd D1, 66-query suite, server time):

| Documents per shard | p50 / p95 (exhaustive ranking) | p50 / p95 with `rankWindow` (20% of the shard) |
| ------------------- | ------------------------------ | ---------------------------------------------- |
| 100k                | 32 / 57 ms                     | —                                              |
| 1M                  | 104 / 441 ms                   | —                                              |
| 1.25M               | 121 / 537 ms                   | 67 / 224 ms (250k)                             |
| 2.5M                | 264 / 1,114 ms                 | 102 / 445 ms (500k)                            |
| 5M                  | 516 / 2,511 ms                 | —                                              |

On Cloudflare add the Worker ↔ D1 round trips (≈ 5–15 ms each; most queries need one) — see
[benchmarks.md](benchmarks.md).

**Writes.** One D1 database ingested ≈ 2,900 documents/s from one writer (remote, 100k-document run); writes to
different shards proceed in parallel.

## Knobs

| Option (sqlite)   | Default | Raise it                                                                                                          | Lower it                                                                                                     |
| ----------------- | ------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `window`          | 1000    | exact counts/facets for more queries                                                                              | fewer rows read per query (≈ window × (3 + facets))                                                          |
| `sortScanLimit`   | 20000   | exact sorting of broader queries (rows read ≈ 1–1.5 × matches with an index on the first sort key, ≈ 4 × without) | cheaper sorted queries (window-sorted beyond)                                                                |
| `rankWindow`      | off     | —                                                                                                                 | bound latency on big shards: rank broad queries among the most recent N docs (refresh with `refreshStats()`) |
| `prefixIndex`     | `[3]`   | `[2, 3]`: faster 2-letter prefixes (+17% size)                                                                    | `false`: smallest index                                                                                      |
| `minPrefixLength` | 3       | fewer, cheaper completions                                                                                        | 2-letter typeahead (slow on big shards without `[2]`)                                                        |
| `indexSortable`   | true    | —                                                                                                                 | `false` / a list: −1 row written per doc per field                                                           |

Request-level: send `prefix: false` for submitted searches (completion of the last word roughly doubles the
ranking cost); request facets only when the UI shows them (each facet adds ≈ 1 row per window match).

## Recency-ranked big shards

When documents are inserted roughly in time order (job postings, news, listings), the window semantics line up with
what users want: counts and facets beyond the window are estimated from the most recent matches, and `rankWindow`
ranks broad queries only among the most recent N documents (narrow queries are always ranked in full). For corpora
where old documents are as important as new ones, shard instead.

## Keeping counts exact

Exact totals and facets for broad queries cost one row per match. If a page must show exact numbers for broad
filters (e.g. "12,431 jobs in Texas"), precompute them: `refreshStats()` gives whole-index facet counts (used for
unfiltered queries); for specific filter combinations, maintain counters in your own table.
