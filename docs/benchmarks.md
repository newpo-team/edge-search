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
7. **Exact sorts are the expensive query class**: a full sort reads ≈ 3–4 rows per match; since the index walk (see
   [production-shaped queries](#production-shaped-queries-sparse-rowids-700k-documents)) an indexed first key costs
   ≈ 1–1.5 rows per match. Before it: an exact sort read ≈ 4 rows per match. `sortScanLimit` (20k per
   shard) caps it; above, results are sorted within the window (`meta.sortExact: false`). With 4 shards more queries
   fall under the per-shard limit, so sorted queries read more rows (avg 86k vs 6.7k on one shard) but stay exact.
8. **Maintenance** (`refreshTerms` + `refreshStats`) reads the whole shard: 2.5 minutes per 2.5M-document shard with a
   warm page cache locally (longer cold); schedule it hourly or nightly, not per write.

## Production-shaped queries (sparse rowids, 700k documents)

A production job-board index (2 shards of ≈ 570k documents, rowids up to ≈ 770k after deletes) spent most of its
search rows on exact sorts and was slowest on nearest-first geo queries; `rankWindow` (500k) left ≈ 29% of each shard
unreachable by relevance ranking. This run reproduces that shape locally: `build.ts --count 1000000 --geo --sparse
40:750000` (1M postings with a lat/lng point, then ≈ 40% of the first 750k removed: 700k documents, rowids 1–1M),
`rankWindow` 500k, queried through the bench Worker (local workerd D1, real row counters), `bench/perf.ts`, 5 reps
after a warm-up; times are server-side p50 / p95 in ms on a shared machine (±30% noise between runs). Before = the
release before these changes, after = this branch. Raw: `bench/results/local/perf/` (`perf-before/after.json`, `suite-before/after.json`).

| Query (limit 25)                            | rows read before       | rows read after       | before p50 / p95 | after p50 / p95 | trips   |
| ------------------------------------------- | ---------------------- | --------------------- | ---------------- | --------------- | ------- |
| rank broad "engineer"                       | 1,087                  | 1,085                 | 365 / 398        | 422 / 469       | 1 → 1   |
| rank broad "registered nurse"               | 1,088                  | 1,086                 | 31 / 33          | 38 / 45         | 1 → 1   |
| sort posted, city=Denver (8k matches)       | 37,555                 | 17,512                | 40 / 54          | 16 / 17         | 2 → 2   |
| sort posted, "pharmacist"                   | 48,044                 | 19,060                | 48 / 61          | 22 / 28         | 2 → 2   |
| sort salary, "kubernetes terraform"         | 35,721                 | 15,627                | 47 / 58          | 33 / 52         | 2 → 2   |
| sort 2 keys, city=Denver                    | 37,555                 | 17,705                | 31 / 50          | 34 / 36         | 2 → 2   |
| sort posted, city=Boise (2k matches)        | 14,671                 | 14,668                | 25 / 31          | 24 / 29         | 2 → 2   |
| sort posted, city=Denver, 5 cursor pages    | 187,275                | 95,175                | 215 / 225        | 123 / 152       | 10 → 10 |
| near Denver 40 km, `_distance`              | 39,557                 | 7,814                 | 49 / 76          | 22 / 45         | 2 → 2   |
| near Boise 30 km, `_distance`               | 16,721                 | 7,785                 | 32 / 32          | 35 / 35         | 2 → 2   |
| near Denver 40 km + "engineer", `_distance` | 21,838                 | 8,118                 | 80 / 85          | 70 / 81         | 2 → 2   |
| near Denver, `_distance`, 5 cursor pages    | 197,507                | 43,198                | 273 / 303        | 176 / 199       | 10 → 10 |
| near NYC 80 km (150k matches), `_distance`  | 7,489 (window-sorted)  | 12,010 (exact)        | 12 / 21          | 37 / 48         | 1 → 2   |
| near NYC, `_distance`, 5 cursor pages       | 37,195 (window-sorted) | 78,155 (exact)        | 75 / 92          | 128 / 130       | 5 → 10  |
| sort posted, state=TX (95k matches)         | 5,011 (window-sorted)  | 5,008 (window-sorted) | 6 / 6            | 8 / 9           | 1 → 1   |

- **rankWindow**: the window now holds 500k documents instead of the ≈ 400k between `max(rid) − 500k` and the top,
  so broad relevance queries rank 25% more documents (latency up accordingly, rows read unchanged). The boundary
  refresh (`refreshRankWindow()`) reads 500k rows in 77 ms (walking the documents table instead: 1.9 s).
- **Exact sorts** with an indexed first key: −53% to −60% rows, cursor pages −49%. Sparse matches (Boise) keep the
  full sort, which is cheaper there.
- **Nearest first**: −50% to −80% rows for radii under `sortScanLimit`; radii above it are now exact instead of sorted
  within the window, at ≈ 12k rows a page.

The standard 64-query suite on the same shard (3 reps; `bench/run.ts --geo`), before → after:

| Class    | rows read (avg) | server p50 / p95 ms   |
| -------- | --------------- | --------------------- |
| keyword  | 997 → 1,008     | 101 / 433 → 92 / 331  |
| prefix   | 1,042 → 1,040   | 107 / 389 → 135 / 297 |
| filtered | 1,305 → 1,315   | 157 / 266 → 195 / 404 |
| faceted  | 8,676 → 8,681   | 123 / 300 → 130 / 333 |
| typo     | 1,668 → 1,664   | 73 / 335 → 74 / 300   |
| sorted   | 14,032 → 7,823  | 45 / 79 → 33 / 51     |
| browse   | 3,415 → 3,413   | 8 / 15 → 9 / 9        |

Filtered and a few keyword queries are slower because they are now correct: a narrow query (≤ `window` matches) whose
matches lie partly below the rank window used to return only the in-window ones; it is now re-ranked over all of its
matches (one extra statement, +60 rows; the FTS5 doclists are then decoded over the whole shard, e.g. +190 ms for
"mechanical engineer" with two keyword filters). Relevance evaluation (`pnpm relevance`) is unchanged.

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

## Segments v2 vs D1 and Segments v1 (198,646 real job postings)

End-to-end head-to-head benchmark comparing **Baseline A (`sqlite` 2-shard D1 in workerd)**, **Baseline B (`segments`
v1)**, and **Format v2 (`SegmentsV2Index` Worker + `openCdnSearchIndex` Zero-Worker CDN)** on a real-world job-board
corpus (**198,646 documents**, frozen SHA256 `8b5bdcfc291677b2`). Full harness, exact reference oracle, and cost model:
[bench/visajobs/](../bench/visajobs/README.md).

### Method & Anti-Cheating Verification

- **Queries**: 1,220 unique queries across 10 classes (`filtered_browse`, `geo_distance`, `sorted`, `keyword_rare`,
  `keyword_broad`, `faceted`, `prefix_typeahead`, `synonym`, `typo`, `zero_hit_tail`), evaluated in:
  1. **Strict Cold**: isolate LRU, Hot Header cache, decoded cache, and Cache API completely cleared before every query.
  2. **Zipf (α = 0.9) steady-state stream**: 2,000 queries with realistic cache sharing (zero query-result memoization).
  3. **Deep cursors**: 60 × 5-page cursor walks verifying 100% disjointness across pages.
  4. **Unseen adversarial split**: 100 freshly seeded queries (`seed=1245429083`) generated at runtime and verified
     pre-churn against the exact oracle.
  5. **Incremental churn**: 1,500 upserts + 500 deletes verified against post-churn ground truth.
  6. **Zero-Worker CDN simulation**: 50 distinct cold browser sessions × 10 queries = 500 Zipf queries sharing a real
     bounded 128 MiB HTTP CDN PoP cache keyed strictly by exact `URL + Range` header (no hardcoded hit rates).
  7. **Hard 128 MB isolate memory check**: standalone subprocess under `node --max-old-space-size=96` measuring true V8
     `heapUsed + arrayBuffers + external + rss` across 200 diverse Zipf queries.
- **Exact Reference Oracle**: brute-force `@edge-search/core` evaluator with zero window caps, zero `sortScanLimit`
  truncation, and zero pruning — auditing 7 gates (filter precision, exact sort order, total MAPE, facet MAPE, zero-hit
  exactness, payload integrity, and NDCG@10 / Recall@min(20, limit)).

### Head-to-Head Summary (198,646 real documents)

| Metric                                             | Baseline A (`sqlite` 2-shard D1) | Baseline B (`segments` v1) | **Format v2 (`SegmentsV2Index`)**                      |
| -------------------------------------------------- | -------------------------------- | -------------------------- | ------------------------------------------------------ |
| Storage (198,646 docs)                             | 176.5 MB (888 B/doc)             | 47.2 MB (238 B/doc)        | **40.9 MB (206 B/doc)** (4.3× vs D1)                   |
| Full build (wall / CPU)                            | 120.5 s / 28.8 s                 | 15.0 s / 16.2 s            | **8.4 s / 10.8 s** (14.3× vs D1)                       |
| Strict Cold local wall p50 / p95                   | 7.5 / 26.5 ms (D1 SQL)           | 22.1 / 149.2 ms            | **5.23 / 13.03 ms** (11.4× p95 vs v1)                  |
| Strict Cold CF-calibrated wall p50 / p95           | 19.5 / 39.5 ms                   | 338.8 / 570.2 ms           | **231.6 / 249.8 ms** (4.91 waves, 17.8 R2)             |
| Zipf(0.9) local wall p50 / p95                     | 10.5 / 24.5 ms                   | 21.7 / 144.9 ms            | **2.36 / 7.15 ms** (20.3× p95 vs v1)                   |
| Zipf(0.9) CF-calibrated wall p50 / p95             | 22.5 / 37.5 ms                   | 33.2 / 216.9 ms            | **5.49 / 53.24 ms** (4.1× p50 vs D1)                   |
| Zipf(0.9) CPU p50 / p95 / avg                      | 1.5 ms (Worker only)             | 26.7 / 210.8 / 46.3 ms     | **2.80 / 20.99 / 5.65 ms** (9.5×–10× vs v1)            |
| Zipf(0.9) R2 GETs / cache hit rate                 | 7,886 D1 rows / 0%               | 2.20 / 96.5%               | **0.21 / 99.2%**                                       |
| Zero-Worker CDN (50 cold browsers)                 | n/a                              | n/a                        | **95.16% PoP hit** (`6.13 MB` browser RAM)             |
| 128 MB Workers isolate (`--max-old-space-size=96`) | —                                | —                          | **PASS: 26.3 MB heap + 60.4 MB AB = 86.8 MB**          |
| Cursor 5-page disjoint / avg CF ms                 | 100% / 113.5 ms                  | 100% / 381.2 ms            | **100% / 129.0 ms** (3.0× vs v1)                       |
| Churn (1.5k upserts + 500 deletes)                 | PASS · 4.67 D1 wr/upsert         | PASS · 32 R2 Class A       | **PASS · 3 R2 Class A**                                |
| Oracle Filter Precision (violations)               | 100.000% (0)                     | 100.000% (0)               | **100.000% (0)**                                       |
| Oracle Sort Exact Order Rate                       | 100.0%                           | 97.9%                      | **100.0%**                                             |
| Oracle Total MAPE / Facet MAPE                     | 7.3% / 11.9%                     | 2.8% / 16.7%               | **0.0% / 0.0% (exact)**                                |
| Oracle Zero-Hit Exact / Payload                    | 80.7% / 100%                     | 80.7% / 100%               | **100.0% / 100.0%**                                    |
| Oracle NDCG@10 / Recall@min(20, limit)             | 0.7504 / 0.464                   | 0.2776 / 0.206             | **0.9933 / 0.9256** (`typo` NDCG **0.9736**)           |
| Unseen Adversarial Audit (100 unseen queries)      | —                                | —                          | **0 viol · 100% sort/zero · NDCG 0.9959 · Rec 0.9419** |

### Per-Class Zipf(0.9) Latency & CPU (Format v2, 198,646 real documents)

| Class              | Zipf local wall p50 | Zipf CPU p50 | Notes                                                       |
| ------------------ | ------------------- | ------------ | ----------------------------------------------------------- |
| `zero_hit_tail`    | **0.77 ms**         | **0.99 ms**  | 208× faster CPU vs `segments` v1 (`205.6 ms`)               |
| `geo_distance`     | **1.29 ms**         | **1.40 ms**  | 1.97 ms CF-calibrated (52× faster CPU vs v1)                |
| `filtered_browse`  | **1.73 ms**         | **1.99 ms**  | 4.09 ms CF-calibrated, 0.0% exact facet MAPE                |
| `sorted`           | **2.01 ms**         | **2.37 ms**  | 6.25 ms CF-calibrated, 100.0% exact sort order              |
| `keyword_rare`     | **2.34 ms**         | **2.74 ms**  | exact totals & facets                                       |
| `prefix_typeahead` | **2.60 ms**         | **2.86 ms**  | 1-block cache + zero-alloc sorted merge                     |
| `faceted`          | **2.87 ms**         | **3.33 ms**  | 0.0% exact facet MAPE                                       |
| `typo`             | **3.07 ms**         | **3.55 ms**  | SymSpell CSR + char-mask (down 10× from pre-Wave-1 35.7 ms) |
| `keyword_broad`    | **3.25 ms**         | **3.63 ms**  | contiguous posting cache + Block-Max WAND                   |
| `synonym`          | **3.56 ms**         | **3.56 ms**  | exact post-filter OR fallback                               |

**Auxiliary operations (198,646 real documents):**

- **Columnar rollups (`computeRollups`)**: 1D + 2D (`1,167` groups) + `1d` / `7d` / `30d` rolling windows in
  **33.6 ms** (0 D1 ops).
- **Compressed BlobPacks (`BlobPackWriter` / `BlobPackReader`)**: 512 real HTML descriptions → **7.28× compression**,
  **512× fewer R2 Class A PUTs (1 PUT)**, 1 Range GET of 2.8 KB, 100% byte-exact.

## Segments backend (R2)

The [`segments`](segments-design.md) backend on Cloudflare: 10M and 100M synthetic job postings (same generator,
schema and 66-query suite as above) built offline on batch CPU containers and uploaded to R2, queried from a Worker
in IAD. Reproduce: [bench/segments/README.md](../bench/segments/README.md); raw results in `bench/results/segments/`.

**Method.** Each query runs once **cold** (a fresh index object with no isolate cache and no Cache API: every page from
R2) and 1 + 5 times **warm** (isolate page LRU + Cache API). Workers freezes timers during CPU work, so the in-Worker
cold time counts only I/O waits (¹); warm latency is measured at the client and includes the network hop (²); CPU time
per class comes from Workers analytics (`workersInvocationsAdaptive`, p50 of the class's requests; the runner pauses
70 s between classes) (³). Peak MB = the most page + decoded-postings bytes one query held (⁴; budget 16 MiB, plus reads
in flight). $ per million queries (⁵) = $0.30 request + CPU-ms × $0.02/M + R2 GETs × $0.36/M at list prices beyond
the included allowances (Workers Paid: 10M requests, 30M CPU-ms, R2 10M Class B per month — checked 2026-12-03); warm
queries read ~0 R2 objects, so their cost is request + CPU.

**Build.** 10M documents: 10 containers × 1M in ~3 min wall (≈ 9–10k docs/s per 2-vCPU container, ≤ 1.2 GB RSS) or
one 10M segment on one container in 26 min (3.2 GB RSS). 100M: 10 containers × 10M in ~30 min wall (≤ 3.4 GB RSS
each). Index size: **413–415 bytes per document** (postings 204, stored documents 163, doc-value columns 26, id table 20)
vs ≈ 1,780 for sqlite with the default prefix index: 4.1 GB for 10M, 41 GB for 100M.

### 10M documents

Two layouts of the same corpus: 10 segments of 1M (built in parallel) and one segment of 10M.

**10m-s10x1m** (s10x1m, options {})

| Class    | cold p50 / p95 ms¹ | warm p50 / p95 ms² | CPU p50 ms cold / warm³ | R2 GETs cold (avg) | MB read cold (avg) | peak MB⁴ | $ / 1M queries cold / warm⁵ |
| -------- | ------------------ | ------------------ | ----------------------- | ------------------ | ------------------ | -------- | --------------------------- |
| keyword  | 1495 / 2567        | 443 / 959          | 491 / 387               | 135                | 16.4               | 17.2     | $59 / $8                    |
| prefix   | 2315 / 19303       | 985 / 5313         | 267 / 372               | 240                | 23.2               | 20.0     | $92 / $8                    |
| filtered | 3313 / 6246        | 1073 / 3014        | 1366 / 807              | 228                | 27.5               | 18.3     | $110 / $17                  |
| faceted  | 2220 / 5066        | 716 / 1595         | 789 / 598               | 224                | 29.9               | 18.9     | $97 / $12                   |
| typo     | 1528 / 2413        | 453 / 1365         | 320 / 474               | 124                | 13.6               | 17.2     | $51 / $10                   |
| sorted   | 1854 / 6332        | 291 / 1532         | 557 / 224               | 149                | 25.2               | 17.3     | $65 / $5                    |
| browse   | 949 / 1682         | 408 / 1213         | 241 / 215               | 75                 | 14.9               | 23.4     | $32 / $5                    |
| **all**  | 1884 / 5090        | 586 / 2368         | 576 / 440               | 178                | 22.0               | 23.4     | $76 / $9                    |

**10m-s1x10m** (s1x10m, options {})

| Class    | cold p50 / p95 ms¹ | warm p50 / p95 ms² | CPU p50 ms cold / warm³ | R2 GETs cold (avg) | MB read cold (avg) | peak MB⁴ | $ / 1M queries cold / warm⁵ |
| -------- | ------------------ | ------------------ | ----------------------- | ------------------ | ------------------ | -------- | --------------------------- |
| keyword  | 3579 / 7136        | 359 / 1318         | 599 / 334               | 58                 | 13.0               | 17.2     | $33 / $7                    |
| prefix   | 3011 / 29996       | 892 / 6640         | 170 / 202               | 69                 | 15.9               | 17.1     | $29 / $4                    |
| filtered | 6196 / 9814        | 624 / 1905         | 680 / 598               | 105                | 20.5               | 17.3     | $52 / $12                   |
| faceted  | 2792 / 4712        | 597 / 1816         | 572 / 512               | 70                 | 18.3               | 17.2     | $37 / $11                   |
| typo     | 1637 / 4191        | 246 / 1054         | 206 / 121               | 54                 | 9.7                | 17.2     | $24 / $3                    |
| sorted   | 1659 / 17359       | 184 / 1899         | 276 / 165               | 59                 | 17.6               | 17.2     | $27 / $4                    |
| browse   | 904 / 1181         | 73 / 324           | 74 / 71                 | 18                 | 2.5                | 4.2      | $8 / $2                     |
| **all**  | 2792 / 7435        | 347 / 1941         | 368 / 286               | 67                 | 15.1               | 17.3     | $32 / $6                    |

¹ In-Worker time, I/O waits only (Workers freezes timers during CPU). ² At the client, including the network hop.
³ Workers analytics, p50 of the class. ⁴ Page budget 16 MiB + reads in flight. ⁵ List prices beyond the allowances.

**First version, for comparison** (10 × 1M, before narrow columns, numeric trie terms, bitmaps for dense keywords,
readahead and split limits; `10m-10seg-v1.json`): cold p50 / p95 3.9 s / 47 s, 795 R2 GETs per cold query (sorted
2,609, filtered 1,278), warm 1.4 s / 9.6 s. The as-built layout cut cold reads 4.5× (10 segments) to 12× (1 segment).

### 100M documents

10 segments of 10M. **With `rankWindow: 5_000_000`** (relevance ranks the newest 5M documents; totals and facets are
still estimated over the whole index) — the recommended setting for recency-ordered corpora at this size:

**100m-s100m-rw5m** (s100m, options {"rankWindow":5000000})

| Class    | cold p50 / p95 ms¹ | warm p50 / p95 ms² | CPU p50 ms cold / warm³ | R2 GETs cold (avg) | MB read cold (avg) | peak MB⁴ | $ / 1M queries cold / warm⁵ |
| -------- | ------------------ | ------------------ | ----------------------- | ------------------ | ------------------ | -------- | --------------------------- |
| keyword  | 2587 / 8005        | 160 / 743          | 287 / 144               | 138                | 15.3               | 17.2     | $56 / $3                    |
| prefix   | 1796 / 11720       | 170 / 2108         | 142 / 118               | 132                | 11.6               | 16.7     | $51 / $3                    |
| filtered | 7603 / 13030       | 268 / 2159         | 733 / 236               | 188                | 24.3               | 17.5     | $83 / $5                    |
| faceted  | 3539 / 7741        | 345 / 698          | 250 / 282               | 150                | 16.0               | 17.2     | $59 / $6                    |
| typo     | 3124 / 7102        | 136 / 402          | 339 / 109               | 137                | 14.0               | 17.0     | $56 / $2                    |
| sorted   | 1693 / 7210        | 100 / 648          | 205 / 75                | 105                | 12.1               | 16.4     | $42 / $2                    |
| browse   | 1736 / 1825        | 270 / 594          | 346 / 152               | 79                 | 13.7               | 21.6     | $36 / $3                    |
| **all**  | 2517 / 11425       | 190 / 1364         | 329 / 159               | 140                | 15.6               | 21.6     | $57 / $3                    |

**Exhaustive ranking** (no `rankWindow`) was stopped after the keyword and typeahead classes (25 queries): broad
queries scan their whole posting lists across 10 segments.

| Class   | queries | cold p50 / p95 ms¹ | R2 GETs cold (avg) | R2 GETs cold (max) |
| ------- | ------- | ------------------ | ------------------ | ------------------ |
| keyword | 15      | 4294 / 27928       | 820                | 2535               |
| prefix  | 10      | 1878 / 31204       | 1013               | 3407               |

`software engineer` alone (19.7M matches) read 1,253 objects / 264 MB of postings. Before `minPrefixLength` (3) was
added, a 2-letter typeahead (`nurse pr`) exceeded the Worker's per-invocation request limit (10,000) cold.

### Findings

1. **Storage is the win**: 413 bytes per posting in R2 — 41 GB for 100M documents, $0.62 / month, no 10 GB limit, no
   shards to manage. The same corpus on D1 would take ~20 databases and ≈ $130 / month of storage.
2. **Queries cost more and take longer than sharded sqlite.** At 10M, cold p50 1.9–2.8 s (sharded sqlite at 5M on 4
   shards: ≈ 120 ms p50 / 540 ms p95 server time, local estimate), warm p50 0.35–0.6 s at the client. The Worker does
   the scoring in JavaScript (CPU p50 0.3–0.6 s per query at 10M) and every cold step is an R2 round trip (40–90 ms).
3. **Warm traffic is cheap**: with the Cache API and the isolate LRU, repeated queries read ~0 R2 objects; cost is
   request + CPU: $3–9 per million queries (sharded sqlite: $5–21 per million, mostly rows read).
4. **Cold traffic costs R2 reads**: 67–178 GETs per cold query at 10M ($32–76 per million), 140 at 100M with
   `rankWindow` ($57 per million). Fewer, larger segments read less; more segments answer cold queries faster.
5. **`rankWindow` makes 100M behave like 10M**: with the newest 5M ranked, 100M answers in p50 2.5 s cold / 0.19 s warm
   with 140 GETs; without it, broad queries read hundreds to thousands of objects.
6. **The memory bound holds at scale**: the largest query held 21.6 MiB at 100M and 23.4 MiB at 10M (16 MiB page
   budget + reads in flight); no request hit the 128 MB isolate limit.
7. **Building is cheap and parallel**: ≈ 9–10k documents/s per 2-vCPU container; 100M in 30 minutes on 10 containers
   ($3.35 of batch compute for every build of this benchmark together).
