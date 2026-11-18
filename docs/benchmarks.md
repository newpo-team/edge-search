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

## Results

<!-- RESULTS -->
