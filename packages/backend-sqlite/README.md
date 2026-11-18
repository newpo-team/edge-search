# @edge-search/sqlite

SQLite FTS5 search backend for Cloudflare D1 and Durable Object SQLite (and `node:sqlite` for tests and offline
builds). Millions of documents per database, a predictable number of billed rows per query, typo tolerance,
filters, facets, sorting, cursors and highlights.

```ts
import { d1Driver, SqliteIndex } from '@edge-search/sqlite';

const jobs = new SqliteIndex({ driver: d1Driver(env.DB), name: 'jobs', schema });
await jobs.upsert(docs);
const res = await jobs.search({ q: 'registred nurse', filters: { state: 'TX' }, facets: ['company'] });
// res.suggestion === 'registered nurse'
```

Inside a Durable Object: `durableObjectDriver(this.ctx.storage)`. In Node: `import { nodeDriver } from
'@edge-search/sqlite/node'`.

Docs: [options](../../docs/api.md#edge-searchsqlite), [how queries run](../../docs/architecture.md#sqlite-backend),
[costs](../../docs/costs.md), [benchmarks](../../docs/benchmarks.md).
