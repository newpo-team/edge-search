# @edge-search/sharded

Scatter-gather search over N shards — D1 databases, Durable Objects, or any `SearchIndex` — with `hash(id) mod N`
routing, parallel queries, per-shard timeouts and partial results, score or reciprocal-rank-fusion merging, summed
facets and exact cursor paging.

```ts
import { ShardedIndex } from '@edge-search/sharded';
import { d1Driver, SqliteIndex } from '@edge-search/sqlite';

const shards = [env.JOBS_0, env.JOBS_1, env.JOBS_2, env.JOBS_3].map(
  (db) => new SqliteIndex({ driver: d1Driver(db), name: 'jobs', schema }),
);
const jobs = new ShardedIndex({ name: 'jobs', schema, shards, timeoutMs: 2000 });
```

Docs: [sharding](../../docs/sharding.md) (score comparability, sizing, rebalancing).
