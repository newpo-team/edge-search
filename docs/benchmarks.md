# Benchmarks

How fast and how expensive is the sqlite backend at 100k, 1M and 5M documents, on 1, 2 and 4 shards?

## Method

**Corpus.** `bench/generator/jobs.ts` generates realistic job postings deterministically and in constant memory:
titles from seven job families (software, data, healthcare, engineering, finance, research, business) with seniority
and specialties, Zipf-distributed companies (50k), 70 US cities, 3–6 skills, salaries, posting days and a
400–900 character description. ≈ 920 bytes of JSON per document. Schema: 4 text fields (title ×6, company ×4,
skills ×2, description ×1), 8 filterable fields, 5 facets, 2 sortable fields with B-tree indexes; `window` 1,000,
`prefixIndex` `[3]`.

**Queries.** `bench/queries.ts`: 66 queries in seven classes, each run 1 + 5 times (warm-up excluded):

| Class    | Examples                                                                                            |
| -------- | --------------------------------------------------------------------------------------------------- |
| keyword  | `software engineer`, `registered nurse`, `kubernetes aws` (submitted: `prefix: false`)              |
| prefix   | `softw`, `data sci`, `nurse pr` (typeahead, limit 10)                                               |
| filtered | keyword + `state`, `remote`, `visa_sponsor` + `state any`, `salary_max ≥ 150k`, two keyword filters |
| faceted  | keyword + 3 facets                                                                                  |
| typo     | `sofware enginer`, `registred nurse`, `kubernets`, `pharmacsit`                                     |
| sorted   | keyword sorted by `posted_day` or `salary_max` desc                                                 |
| browse   | empty query + 4 facets; category filter + facet; state filter sorted by date                        |

**Where.** Local runs use `wrangler dev` (workerd's D1 implementation, SQLite on local disk, one machine; 8 vCPU,
shared with other work). Shards are built offline with `node:sqlite` running the same `SqliteIndex` code and SQL
(`bench/local/build.ts`) straight into wrangler's local D1 files, then queried through the bench Worker
(`bench/worker`), so the reported **rows read are D1's own counters**. A remote run on Cloudflare (one D1 database,
100k documents, loaded by the same Worker generating the documents in place) calibrates local against production:
rows read are identical per query class, and remote server latency was within a few milliseconds of local plus the
Worker ↔ D1 round trips (see the calibration table). 1M and 5M were not loaded remotely (budget): their latencies are
local measurements, their rows read and costs apply unchanged to production.

**Metrics.** _server_ = time inside the bench Worker for one search (includes every D1 round trip); _client_ adds the
HTTP hop from the runner. Rows read = sum of D1 `rows_read` over the statements of one search. Cost per million
queries = Workers request ($0.30/M) + 1.5 ms CPU ($0.02/M ms; measured p50 0.9 ms, p90 2.0 ms on Cloudflare) + rows
read × $0.001/M, at list price beyond the included allowances. Ingest cost = rows written × $1/M (5.0 rows per
document measured, local and remote).

Reproduce:

```sh
pnpm install
# 1. start the local bench worker once to create the D1 files, load marker docs, map files to shards
(cd bench/worker && npx wrangler dev --config wrangler.local.jsonc --persist-to ../.local/wrangler) &
for L in 2 4; do curl -X POST "http://127.0.0.1:8787/load?layout=$L&count=64&seed=$L"; done
curl -X POST "http://127.0.0.1:8787/load?layout=1&count=64"
npx tsx bench/local/identify.ts bench/.local/wrangler/v3/d1/miniflare-D1DatabaseObject > bench/.local/files.json
kill %1
# 2. build + measure every configuration (≈ 1.5 h, one heavy step at a time)
bench/local/pipeline.sh
# 3. tables
npx tsx bench/report.ts
```

The remote calibration (`bench/worker/wrangler.remote.jsonc`) needs a D1 database named `es-bench-100k`; delete it
afterwards.

## Findings

1. **Rows read are small and predictable.** Keyword, typeahead, filtered and typo queries read ≈ 1,000–2,000 rows per
   shard at every scale (the 1,000-match window plus the page), faceted queries ≈ 9,000 (3 facets), so a query costs
   about **$1–10 per million at list price** on one shard (and is free within the 25 billion included rows a month).
   Rows read grow with the number of shards, not with the corpus.
2. **Latency grows with the number of matches per shard.** FTS5 ranks by scoring every match: ≈ 2.4 µs per match on
   a 5M-document shard (`software engineer` matches ≈ 1M postings → 2.4 s). Narrow queries stay fast at any size;
   broad ones set p95.
3. **Shard to cut latency.** p95 halves with each halving of documents per shard: one 5M shard 2.5 s, one 2.5M shard
   1.1 s, one 1.25M shard 0.54 s. On Cloudflare shards run in parallel (separate D1 databases), so a 4-shard query
   costs ≈ the slowest shard + a few ms of merging; locally wrangler dev runs all D1 databases on one thread, which
   is why the "4 shards, sequential" row does not improve.
4. **`rankWindow` bounds the rest.** Ranking only the most recent 250k documents of each 1.25M shard cut p95 from
   537 ms to 224 ms (p50 121 → 67 ms) at the same rows read — the right trade-off for recency-driven corpora such as
   job postings. (It needs the rowid constraint cast to INTEGER for FTS5 to push it down; fixed in v0.1.0.)
5. **Storage**: ≈ 1.79 KB per 920-byte posting (default prefix index `[3]`, two sort indexes): 8.94 GB for 5M on one
   shard — 89% of D1's 10 GB limit. Shard well before that.
6. **Writes**: 5.0 rows written per new document (measured locally and on Cloudflare), $5 per million documents
   beyond the included 50M rows/month. One D1 database ingested 2,886 documents/s from a single writer (remote); the
   offline node builder writes ≈ 4,100–4,300 documents/s into SQLite files.
7. **Exact sorts are the expensive query class**: an exact sort reads ≈ 4 rows per match. `sortScanLimit` (20k per
   shard) caps it; above, results are sorted within the window (`meta.sortExact: false`). With 4 shards more queries
   fall under the per-shard limit, so sorted queries read more rows (avg 86k vs 6.7k on one shard) but stay exact.
8. **Maintenance** (`refreshTerms` + `refreshStats`) reads the whole shard: 2.5 minutes per 2.5M-document shard with a
   warm page cache locally (longer cold); schedule it hourly or nightly, not per write.

## Results

<!-- RESULTS -->

### Scale × shards (local workerd D1; all 66 queries)

| Docs | Shards | Build (node)    | Rows written (ingest) | Ingest cost¹ | Storage / shard              | p50 / p95 / p99, local (shards sequential) | p50 / p95 / p99, one shard of the split (≈ parallel)³ | Rows read / query (avg) | $ / 1M queries² |
| ---- | ------ | --------------- | --------------------- | ------------ | ---------------------------- | ------------------------------------------ | ----------------------------------------------------- | ----------------------- | --------------- |
| 100k | 1      | <1 min (6250/s) | 0.5M                  | $0.50        | 0.18 GB                      | 32 / 57 / 69 ms                            | 32 / 57 / 69 ms                                       | 4,332                   | $4.66           |
| 1M   | 1      | 3 min (4831/s)  | 5.0M                  | $5.00        | 1.79 GB                      | 104 / 441 / 474 ms                         | 104 / 441 / 474 ms                                    | 4,646                   | $4.98           |
| 5M   | 1      | 20 min (4227/s) | 25.0M                 | $25.00       | 8.94 GB                      | 516 / 2511 / 3863 ms                       | 516 / 2511 / 3863 ms                                  | 3,283                   | $3.61           |
| 5M   | 2      | 20 min (4174/s) | 25.0M                 | $25.00       | 4.47 / 4.47 GB               | 506 / 2368 / 2870 ms                       | 264 / 1114 / 1257 ms                                  | 6,341                   | $6.67           |
| 5M   | 4      | 19 min (4288/s) | 25.0M                 | $25.00       | 2.23 / 2.24 / 2.24 / 2.24 GB | 462 / 2124 / 2267 ms                       | 121 / 537 / 564 ms                                    | 20,391                  | $20.72          |

¹ At $1.00 per million rows written beyond the 50M included per month. ² Workers request + 1.5 ms CPU + rows read at list prices, all shards. ³ Local wrangler dev runs every D1 database on one thread, so shards run one after another; on Cloudflare each shard is a separate database and they run in parallel, so a sharded query takes about as long as its slowest shard plus a few ms of merging — estimated by querying one shard of the split alone (hash routing makes shards statistically identical).

### Per query class

| Run                                         | keyword p50 / p95 ms · rows | prefix p50 / p95 ms · rows | filtered p50 / p95 ms · rows | faceted p50 / p95 ms · rows | typo p50 / p95 ms · rows | sorted p50 / p95 ms · rows | browse p50 / p95 ms · rows |
| ------------------------------------------- | --------------------------- | -------------------------- | ---------------------------- | --------------------------- | ------------------------ | -------------------------- | -------------------------- |
| remote D1, 100k                             | 28 / 57 · 848               | 40 / 78 · 1,040            | 32 / 48 · 999                | 38 / 73 · 8,051             | 65 / 97 · 1,278          | 55 / 94 · 23,674           | 25 / 75 · 13,898           |
| local, 100k                                 | 28 / 51 · 848               | 34 / 69 · 1,041            | 37 / 57 · 999                | 41 / 67 · 8,051             | 31 / 58 · 1,278          | 27 / 48 · 13,962           | 9 / 43 · 13,898            |
| local, 1M                                   | 86 / 458 · 1,036            | 164 / 468 · 1,041          | 151 / 264 · 1,331            | 125 / 446 · 8,846           | 112 / 430 · 1,731        | 32 / 72 · 18,189           | 10 / 28 · 3,415            |
| local, 5M, 1 shard                          | 464 / 2328 · 1,072          | 887 / 3914 · 1,041         | 814 / 1485 · 1,363           | 665 / 2799 · 9,122          | 559 / 2447 · 1,820       | 94 / 131 · 6,742           | 10 / 16 · 3,415            |
| local, 5M, 2 shards (sequential)            | 438 / 2356 · 2,144          | 893 / 2665 · 2,083         | 760 / 1347 · 2,678           | 643 / 2347 · 18,245         | 581 / 2972 · 3,630       | 92 / 172 · 11,755          | 18 / 43 · 6,831            |
| local, 5M, one of 2 shards                  | 213 / 1107 · 1,072          | 403 / 1257 · 1,041         | 373 / 646 · 1,341            | 294 / 1117 · 9,122          | 270 / 1042 · 1,814       | 48 / 81 · 5,881            | 17 / 539 · 3,415           |
| local, 5M, one of 2 shards, rankWindow 500k | 123 / 430 · 1,073           | 165 / 565 · 1,042          | 272 / 445 · 1,341            | 202 / 440 · 9,123           | 90 / 377 · 1,816         | 54 / 78 · 5,881            | 10 / 22 · 3,415            |
| local, 5M, 4 shards (sequential)            | 424 / 2165 · 4,238          | 807 / 2267 · 4,165         | 740 / 1273 · 5,312           | 615 / 2244 · 35,998         | 549 / 2107 · 7,054       | 117 / 393 · 86,162         | 34 / 71 · 13,661           |
| local, 5M, one of 4 shards                  | 104 / 537 · 1,063           | 201 / 563 · 1,041          | 185 / 326 · 1,330            | 152 / 560 · 9,034           | 132 / 538 · 1,764        | 36 / 121 · 21,612          | 10 / 25 · 3,415            |
| local, 5M, one of 4 shards, rankWindow 250k | 68 / 214 · 1,064            | 87 / 237 · 1,042           | 139 / 226 · 1,328            | 107 / 225 · 9,035           | 52 / 195 · 1,766         | 36 / 96 · 21,612           | 7 / 9 · 3,415              |

### Cost per million queries by class (list prices)

| Run                                         | keyword | prefix | filtered | faceted | typo  | sorted | browse |
| ------------------------------------------- | ------- | ------ | -------- | ------- | ----- | ------ | ------ |
| remote D1, 100k                             | $1.18   | $1.37  | $1.33    | $8.38   | $1.61 | $24.00 | $14.23 |
| local, 100k                                 | $1.18   | $1.37  | $1.33    | $8.38   | $1.61 | $14.29 | $14.23 |
| local, 1M                                   | $1.37   | $1.37  | $1.66    | $9.18   | $2.06 | $18.52 | $3.75  |
| local, 5M, 1 shard                          | $1.40   | $1.37  | $1.69    | $9.45   | $2.15 | $7.07  | $3.75  |
| local, 5M, 2 shards (sequential)            | $2.47   | $2.41  | $3.01    | $18.57  | $3.96 | $12.09 | $7.16  |
| local, 5M, one of 2 shards                  | $1.40   | $1.37  | $1.67    | $9.45   | $2.14 | $6.21  | $3.75  |
| local, 5M, one of 2 shards, rankWindow 500k | $1.40   | $1.37  | $1.67    | $9.45   | $2.15 | $6.21  | $3.75  |
| local, 5M, 4 shards (sequential)            | $4.57   | $4.50  | $5.64    | $36.33  | $7.38 | $86.49 | $13.99 |
| local, 5M, one of 4 shards                  | $1.39   | $1.37  | $1.66    | $9.36   | $2.09 | $21.94 | $3.75  |
| local, 5M, one of 4 shards, rankWindow 250k | $1.39   | $1.37  | $1.66    | $9.37   | $2.10 | $21.94 | $3.75  |

### Calibration: remote D1 vs local workerd D1 (100k docs, same data and queries)

Rows read are identical for every class whose code path did not change between the two runs. The remote run predates the final defaults for exact sorts (`sortScanLimit` 100k → 20k) and short prefixes (`minPrefixLength` 3), which explains the sorted / prefix differences.

| Class    | rows read remote | rows read local | server p50 remote | server p50 local | client p50 remote |
| -------- | ---------------- | --------------- | ----------------- | ---------------- | ----------------- |
| keyword  | 848              | 848             | 28 ms             | 28 ms            | 53.8 ms           |
| prefix   | 1040             | 1041            | 40 ms             | 34 ms            | 66.9 ms           |
| filtered | 999              | 999             | 32 ms             | 37 ms            | 58.2 ms           |
| faceted  | 8051             | 8051            | 38 ms             | 41 ms            | 64.2 ms           |
| typo     | 1278             | 1278            | 65 ms             | 31 ms            | 94.6 ms           |
| sorted   | 23674            | 13962           | 55 ms             | 27 ms            | 83.2 ms           |
| browse   | 13898            | 13898           | 25 ms             | 9 ms             | 52.8 ms           |

<!-- /RESULTS -->
