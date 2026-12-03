import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { compareSearches, DualWriteIndex, shardOf, type SearchSchema } from '@edge-search/core';
import { moveChunk, pruneChunk, SqliteIndex, type MoveCursor, type MovePair } from '@edge-search/sqlite';
import { nodeDriver } from '@edge-search/sqlite/node';
import { ShardedIndex } from '../src/index.js';

// Resharding N → 2N with the shard-move pieces (docs/sharding.md): dual writes over the old and new layouts, a copy
// of the moving half of each old shard, reconcile + verify, the switch, and a prune of what moved.

type Post = { id: string; title: string; kind: string; n: number };
const schema: SearchSchema<Post> = {
  id: 'id',
  fields: { title: {} },
  filterable: ['kind'],
  facets: ['kind'],
  sortable: ['n'],
};
const post = (i: number, extra = ''): Post => ({
  id: `p${i}`,
  title: `post number ${i}${i % 5 === 0 ? ' red' : ''}${extra}`,
  kind: `k${i % 4}`,
  n: i,
});
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, k) => a + k);
const open = () => new SqliteIndex<Post>({ driver: nodeDriver(new DatabaseSync(':memory:')), name: 'm', schema });
async function run(pair: MovePair<Post>, op: 'copy' | 'reconcile' | 'verify', pageSize: number): Promise<MoveCursor> {
  let c: MoveCursor | typeof op = op;
  do c = await moveChunk(pair, c, { pageSize, maxPages: 2 });
  while (!c.done);
  return c;
}
const ids = async (ix: SqliteIndex<Post>) => {
  const out: string[] = [];
  for await (const page of ix.export(50)) out.push(...page.map((d) => d.id));
  return out;
};

describe('resharding 2 → 4 in place with the same pieces', () => {
  it('copies each moving half, switches through dual writes, prunes, and matches a single index', async () => {
    const dbs = range(0, 3).map(() => new DatabaseSync(':memory:'));
    const shard = (i: number) => new SqliteIndex<Post>({ driver: nodeDriver(dbs[i]!), name: 'r', schema });
    const s = range(0, 3).map(shard); // shards 0, 1 exist; 2, 3 are new databases
    const old = new ShardedIndex<Post>({ name: 'r', schema, shards: [s[0]!, s[1]!] });
    const next = new ShardedIndex<Post>({ name: 'r', schema, shards: s });
    const ix = new DualWriteIndex<Post>({ old, new: next, mode: 'off' });
    const truth = open();
    const docs = range(1, 300).map((i) => post(i));
    await ix.upsert(docs);
    await truth.upsert(docs);

    // target j takes the documents of old shard j mod 2 that hash to j under 4 shards
    const pairs = [2, 3].map((j) => ({
      source: s[j % 2]!,
      target: s[j]!,
      filter: (id: string) => shardOf(id, 4) === j,
    }));
    for (const p of pairs) await run(p, 'copy', 25);
    ix.setMode('dual');
    await ix.upsert([post(301), post(7, ' changed')]);
    await truth.upsert([post(301), post(7, ' changed')]);
    await ix.remove(['p9']);
    await truth.remove(['p9']);
    for (const p of pairs) {
      await run(p, 'reconcile', 25);
      const v = await run(p, 'verify', 25);
      expect(v.ok).toBe(true);
      expect(v.totals.skipped).toBeGreaterThan(0); // the half that stays
    }
    // switch reads, then prune the half that moved off shards 0 and 1
    ix.setMode('new');
    for (const i of [0, 1]) {
      let c: MoveCursor | 'prune' = 'prune';
      do c = await pruneChunk(s[i]!, (id) => shardOf(id, 4) === i, c, { pageSize: 30, maxPages: 1 });
      while (!c.done);
      expect(c.totals.removed).toBeGreaterThan(0);
    }
    expect(await ix.count()).toBe(await truth.count());
    for (const [i, sh] of s.entries()) for (const id of await ids(sh)) expect(shardOf(id, 4)).toBe(i);
    const cmp = await compareSearches(
      truth,
      ix,
      [{ q: 'red', limit: 100 }, { q: 'changed' }, { q: 'post', filters: { kind: 'k2' }, limit: 100 }],
      { topN: 100 },
    );
    for (const r of cmp.results) {
      expect(r.sameTotal).toBe(true);
      expect(r.sameIdSet).toBe(true);
      expect(r.sameFacets).toBe(true);
    }
  });
});
