// The backend contract on the real platform implementations (Miniflare's D1 and Durable Object SQLite).
import { env } from 'cloudflare:test';
import { runContract, type Product } from '@edge-search/core/testing';
import { ShardedIndex, type Shard } from '@edge-search/sharded';
import { d1Driver, SqliteIndex, type D1Like } from '@edge-search/sqlite';
import type { Doc } from '@edge-search/core';
import type { SearchShard } from '../src/shard.js';

let n = 0;
const E = env as unknown as Record<string, unknown>;

runContract('sqlite on D1', async (s, docs) => {
  const ix = new SqliteIndex<Product>({ driver: d1Driver(E.DB as D1Like), name: `c${++n}`, schema: s });
  await ix.upsert(docs);
  return ix;
});

runContract(
  'sharded over 2 Durable Objects',
  async (s, docs) => {
    const ns = E.SHARDS as DurableObjectNamespace<SearchShard>;
    const spec = { name: `o${++n}`, schema: s };
    const shards: Shard<Product>[] = [0, 1].map((i) => {
      const stub = ns.get(ns.idFromName(`${spec.name}:${i}`));
      return {
        search: (r) => stub.search(spec, r ?? {}) as never,
        upsert: (d) => stub.upsert(spec, [...d] as Doc[]),
        remove: (ids) => stub.remove(spec, [...ids]),
        get: (ids) => stub.get(spec, [...ids]) as never,
        count: () => stub.count(spec),
      };
    });
    const ix = new ShardedIndex<Product>({ name: spec.name, schema: s, shards });
    await ix.upsert(docs);
    return ix;
  },
  { insertionOrder: false, globalStats: false },
);

runContract(
  'segments on R2',
  async (s, docs) => {
    const { r2Store, SegmentsIndex } = await import('@edge-search/segments');
    const ix = new SegmentsIndex<Product>({
      store: r2Store(E.DATA as never),
      name: `seg${++n}`,
      schema: s,
      pages: { pageSize: 4096 },
    });
    await ix.upsert(docs);
    return ix;
  },
  { insertionOrder: false },
);
