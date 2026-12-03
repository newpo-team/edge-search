# edge-search

Full-text search for Cloudflare Workers that scales from a few hundred to millions of documents — with no
always-on server. The index lives where Cloudflare already keeps your data (R2, D1, Durable Object SQLite), the
query runs in your Worker, and an idle index costs only storage.

- **One API, several backends** — start in memory, move to SQLite FTS5 on D1 or Durable Objects, then shard,
  without changing a search call.
- **Search features you expect**: BM25 with field weights, typo tolerance and "did you mean", search-as-you-type,
  phrases and exclusions, synonyms, filters (keyword, any / all / not, ranges), facet counts, sorting, highlights and
  snippets, stable cursors, CJK / Thai segmentation, recency and numeric ranking boosts, geo radius filters and
  distance sorting.
- **Predictable cost**: every query reads a bounded number of rows (D1 / Durable Objects bill per row read), reported
  in each response.
- **Production pieces included**: a deployable search Worker with API keys, service-binding RPC, R2-staged bulk
  ingestion through Queues, R2 exports/backups and a maintenance cron.
- TypeScript, strict types, one 2 KB runtime dependency (`stemmer`, opt-in Porter stemming), MIT.

| Package                                              | What                                                                              |
| ---------------------------------------------------- | --------------------------------------------------------------------------------- |
| [`@edge-search/core`](packages/core)                 | API types, analyzer, query parser, filters, highlighting, cursors, contract tests |
| [`@edge-search/memory`](packages/backend-memory)     | in-memory index with versioned gzip snapshots in R2 (≤ ~50k docs)                 |
| [`@edge-search/sqlite`](packages/backend-sqlite)     | FTS5 on D1 / Durable Object SQLite / node:sqlite (millions per shard)             |
| [`@edge-search/sharded`](packages/backend-sharded)   | scatter-gather over N shards                                                      |
| [`@edge-search/segments`](packages/backend-segments) | immutable index segments in R2 for 100M+ documents; offline builder CLI           |
| [`@edge-search/worker`](packages/worker)             | the deployable search Worker                                                      |
| [`@edge-search/hybrid`](packages/hybrid)             | hybrid keyword + vector search: Vectorize, Workers AI or your own embeddings, RRF |

## Quick start

```sh
npm install @edge-search/sqlite @edge-search/core
```

```ts
import { d1Driver, SqliteIndex } from '@edge-search/sqlite';
import type { SearchSchema } from '@edge-search/core';

type Job = { id: string; title: string; company: string; description: string; state: string; salary_max: number };

const schema: SearchSchema<Job> = {
  id: 'id',
  fields: { title: { weight: 6 }, company: { weight: 4 }, description: { weight: 1 } },
  filterable: ['state', 'company'],
  facets: ['state'],
  sortable: ['salary_max'],
};

let jobs: SqliteIndex<Job> | undefined; // one per isolate

export default {
  async fetch(req: Request, env: { DB: D1Database }) {
    jobs ??= new SqliteIndex<Job>({ driver: d1Driver(env.DB), name: 'jobs', schema }); // tables are created on first use
    const q = new URL(req.url).searchParams.get('q') ?? '';
    return Response.json(
      await jobs.search({ q, filters: { salary_max: { gte: 120000 } }, facets: ['state'], highlight: true }),
    );
  },
};
// elsewhere: await jobs.upsert(docs); await jobs.remove(ids); cron: jobs.refreshTerms(), jobs.refreshStats()
```

```jsonc
// response
{
  "hits": [{ "id": "j-41", "score": 7.21, "doc": { … }, "highlights": { "title": "Senior <mark>Data</mark> …" } }],
  "facets": { "state": { "CA": 412, "NY": 301 } },
  "total": 1874, "totalExact": true, "facetsExact": true,
  "page": 1, "pages": 94, "limit": 20, "cursor": "c1.eyJr…",
  "took": 31.4, "version": "1750",
  "suggestion": "registered nurse",           // when a typo was corrected
  "meta": { "rowsRead": 1036, "roundTrips": 1 }
}
```

Small catalog? Use the memory backend and keep a snapshot in R2:

```ts
import { openMemoryIndex } from '@edge-search/memory';
const index = await openMemoryIndex(
  { version, store: env.BUCKET, load: loadAllDocs, waitUntil: (p) => ctx.waitUntil(p) },
  'catalog',
  schema,
);
```

A whole search service instead? Deploy [`@edge-search/worker`](docs/worker.md) and call it over a service binding:
`await env.SEARCH.search('jobs', { q: 'nurse', filters: { state: 'TX' } })`.

More in [examples/](examples).

## Which backend?

| Documents                                                              | Backend                            | Typical latency (server)         | Cost driver                   |
| ---------------------------------------------------------------------- | ---------------------------------- | -------------------------------- | ----------------------------- |
| snapshot ≤ ~5 MB gzipped (≈ 50k short listings, ≈ 10–20k job postings) | `memory` (snapshot in R2)          | 1–10 ms after load               | none per query                |
| up to ~1–3M per database                                               | `sqlite` on D1 or a Durable Object | tens of ms; broad queries more   | rows read (≈ 1–10k per query) |
| 3M – 100M                                                              | `sharded` over N sqlite shards     | slowest shard                    | rows read × N                 |
| 100M+, archives, read-mostly                                           | `segments` in R2                   | 0.3–0.6 s warm, 2–3 s cold (10M) | Worker CPU + R2 reads         |

See the [scaling guide](docs/scaling.md) and [cost guide](docs/costs.md).

## Benchmarks

Synthetic job postings (≈ 920 B JSON each: title, company, skills, ~600-character description, location, salary,
dates), 66 typical queries (keyword, typeahead, filtered, faceted, typo, sorted, browse). Local runs use wrangler
dev's D1 (workerd, same SQLite and the same row counters as production — verified against real D1 at 100k
documents). Full methodology, per-class tables and raw results: [docs/benchmarks.md](docs/benchmarks.md).

| Documents | Shards                                  | Storage / shard | Server p50 / p95 | Rows read / query (avg, all shards) | $ / 1M queries¹     |
| --------- | --------------------------------------- | --------------- | ---------------- | ----------------------------------- | ------------------- |
| 100k      | 1 (measured on Cloudflare D1)           | 0.18 GB         | 36 / 86 ms       | 5.5k (mixed suite)                  | $5.9                |
| 1M        | 1                                       | 1.8 GB          | 104 / 441 ms     | 4.6k                                | $5.0                |
| 5M        | 1                                       | 8.9 GB          | 516 / 2,511 ms   | 3.3k                                | $3.6                |
| 5M        | 4 (parallel, est.²)                     | 2.2 GB          | 121 / 537 ms     | 20k (keyword: 4.2k)                 | $21 (keyword: $4.6) |
| 5M        | 4 + `rankWindow` 250k (parallel, est.²) | 2.2 GB          | 67 / 224 ms      | 20k (keyword: 4.2k)                 | $21 (keyword: $4.6) |

Ingest: 5 rows written per document ($5 per million documents beyond the 50M rows/month included); one D1
database took 2,900 documents/s from one writer. Relevance on a hand-judged set: NDCG@10 0.92–0.93 for every
backend ([relevance.md](docs/relevance.md)).

¹ List prices beyond the Workers Paid allowances (25 billion rows read/month are included, so most deployments pay
nothing per query). The mixed suite includes exact sorted queries, the most expensive class.
² Local wrangler dev serves all D1 databases from one thread; on Cloudflare shards run in parallel, so the estimate is
one shard of the split measured alone.

## Documentation

- [Releasing & internal consumers](docs/releasing.md) · [API reference](docs/api.md) · [Hybrid search](docs/hybrid.md) · [Ranking boosts & geo](docs/ranking.md) · [Architecture](docs/architecture.md) · [Scaling guide](docs/scaling.md) ·
  [Cost guide](docs/costs.md) · [Sharding](docs/sharding.md) · [Search Worker](docs/worker.md)
- [Benchmarks](docs/benchmarks.md) · [Relevance](docs/relevance.md) ·
  [FTS5 in Durable Objects](docs/durable-objects.md) · [Limitations](docs/limitations.md) ·
  [Design: R2 segments for 100M+](docs/segments-design.md) · [Roadmap](docs/roadmap.md)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). `pnpm check` runs type checks, lint, format check and the unit tests;
`pnpm test:workers` runs the integration tests in Miniflare. Security issues: [SECURITY.md](SECURITY.md).

## Third-party code

edge-search reuses proven open-source work instead of re-implementing it (details and licence texts in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)):

| What                                   | From                                                                             | Licence             | How                                                                     |
| -------------------------------------- | -------------------------------------------------------------------------------- | ------------------- | ----------------------------------------------------------------------- |
| typo candidates, memory backend        | [MiniSearch](https://github.com/lucaong/minisearch) `fuzzySearch`                | MIT                 | adapted (`core/src/fuzzy.ts`): runs over a sorted array, swaps = 1 edit |
| typo candidates, sqlite backend        | [SymSpell](https://github.com/wolfgarbe/SymSpell) symmetric deletes              | MIT                 | algorithm (delete keys in a table)                                      |
| Porter stemming (`stemming: 'porter'`) | [stemmer](https://github.com/words/stemmer)                                      | MIT                 | dependency                                                              |
| document → shard hash                  | [cyrb53](https://github.com/bryc/code/blob/master/jshash/experimental/cyrb53.js) | public domain / MIT | copied (`core/src/hash.ts`)                                             |

Evaluated and not used: MiniSearch's `SearchableMap` as a dependency (a radix tree: +15 MB per 50k terms, no swaps),
mnemonist's SymSpell (≈ 185 MB in memory at 50k terms) and BK-tree (3× slower than a scan), fastest-levenshtein (no
swaps), Snowball stemmers (≈ 330 KB), larger stop-word lists (no relevance change). Numbers in
[architecture.md](docs/architecture.md#typo-candidates).

## License

[MIT](LICENSE)
