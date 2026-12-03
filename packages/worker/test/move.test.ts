// Moving shards on the real platform implementations (Miniflare's D1 and Durable Object SQLite): the HTTP endpoints in
// bounded chunks, every mode of a D1 `move` config, in-place resharding 2 → 4, and the dual-write contract over D1 + DO.
import { env, SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { DualWriteIndex, shardOf, type Doc } from '@edge-search/core';
import { products, runContract, type Product } from '@edge-search/core/testing';
import { ShardedIndex, type Shard } from '@edge-search/sharded';
import { d1Driver, SqliteIndex, type D1Like } from '@edge-search/sqlite';
import type { D1IndexConfig } from '../src/config.js';
import { moveCompare, moveSample, moveStatus, moveStep, type MoveJobResult } from '../src/move.js';
import { openConfigured } from '../src/open.js';
import type { SearchShard } from '../src/shard.js';

const E = env as unknown as Record<string, unknown>;
const admin = { authorization: 'Bearer admin-key-2', 'content-type': 'application/json' };
const call = (path: string, init: RequestInit = {}) => SELF.fetch(`https://search.test${path}`, init);
const post = (path: string, body: unknown, headers: Record<string, string> = admin) =>
  call(path, { method: 'POST', headers, body: JSON.stringify(body) });

type Job = { id: string; title: string; kind: string; n: number };
const jobSchema = { id: 'id', fields: { title: {} }, filterable: ['kind'], facets: ['kind'], sortable: ['n'] };
const job = (i: number, extra = ''): Job => ({
  id: `j${i}`,
  title: `job ${i}${i % 5 === 0 ? ' nurse' : ''}${extra}`,
  kind: `k${i % 3}`,
  n: i,
});
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, k) => a + k);

/** Drives a job to the end through cursor re-entry; returns the last result and the number of calls. */
async function drive(step: (cursor: MoveJobResult['cursor']) => Promise<MoveJobResult>) {
  let r = await step(null);
  let calls = 1;
  while (!r.done) {
    r = await step(r.cursor);
    calls++;
  }
  return { r, calls };
}

describe('move endpoints (HTTP)', () => {
  it('copies shard 0 to a new database in chunks, verifies, samples and compares', async () => {
    expect((await post('/v1/indexes/moving/documents', products)).status).toBe(200);
    const status = (await (await call('/v1/indexes/moving/move', { headers: admin })).json()) as {
      pairs: Array<{ source: number; target: number; sourceDocs: number; targetDocs: number }>;
    };
    expect(status.pairs).toHaveLength(1); // shard 1 is the same database in both layouts
    expect(status.pairs[0]).toMatchObject({ source: 0, target: 0, targetDocs: 0 });
    const run = (op: string) =>
      drive(async (cursor) => {
        const res = await post(`/v1/indexes/moving/move/${op}`, { cursor, pageSize: 1, budgetMs: 0 });
        expect(res.status).toBe(200);
        return (await res.json()) as MoveJobResult;
      });
    const copy = await run('copy');
    expect(copy.calls).toBeGreaterThan(1); // one page per call: never one long request
    expect(copy.r.results[0]!.totals.written).toBe(status.pairs[0]!.sourceDocs);
    const verify = await run('verify');
    expect(verify.r.ok).toBe(true);
    const sample = (await (await post('/v1/indexes/moving/move/sample', { n: 5 })).json()) as { ok: boolean };
    expect(sample.ok).toBe(true);
    const cmp = (await (
      await post('/v1/indexes/moving/move/compare', {
        requests: [
          { q: 'video', facets: ['category'] },
          { q: '', sort: [{ field: 'rank' }] },
        ],
      })
    ).json()) as { ok: boolean };
    expect(cmp.ok).toBe(true);
    expect((await post('/v1/indexes/moving/move/prune', {})).status).toBe(400); // nothing to prune: no reshard
    expect((await post('/v1/indexes/moving/move/explode', {})).status).toBe(404);
    expect((await post('/v1/indexes/products/move/copy', {})).status).toBe(400); // no move configured
    const reader = { authorization: 'Bearer search-key', 'content-type': 'application/json' };
    expect((await post('/v1/indexes/moving/move/copy', {}, reader)).status).toBe(403);
  });
});

describe('move modes on D1', () => {
  const base = (table: string, move: D1IndexConfig['move']): D1IndexConfig => ({
    backend: 'd1',
    d1: ['SHARD_0', 'SHARD_1'],
    table,
    schema: jobSchema,
    move,
  });
  const opened = (table: string, move: D1IndexConfig['move']) =>
    openConfigured(E as never, `ix_${table}`, base(table, move));
  const step = (table: string, move: D1IndexConfig['move'], op: 'copy' | 'reconcile' | 'verify' | 'prune') => () =>
    drive(async (cursor) => moveStep(await opened(table, move), op, { cursor, pageSize: 50, budgetMs: 0 }));

  it('off → copy → dual → reconcile → verify → read new → new', async () => {
    const t = 'modes';
    const to = { d1: ['MOVE_0', 'SHARD_1'] };
    const off = await opened(t, { ...to, mode: 'off' });
    await off.index.upsert(range(1, 400).map((i) => job(i)));
    await off.index.remove(
      range(1, 400)
        .filter((i) => i % 4 === 0)
        .map((i) => `j${i}`),
    ); // rowid gaps
    await step(t, { ...to, mode: 'off' }, 'copy')();
    // writes after the copy, before dual: only the old side sees them
    await off.index.upsert([job(1, ' edited'), job(401)]);
    await off.index.remove(['j2']);
    const dual = await opened(t, { ...to, mode: 'dual' });
    await dual.index.upsert([job(402), job(3, ' edited in dual')]);
    const s0 = (await dual.move!.pairs[0]!.pair.source.count()) as number;
    const rec = await step(t, { ...to, mode: 'dual' }, 'reconcile')();
    expect(rec.r.results[0]!.totals).toMatchObject({ missing: 1, changed: 1, extra: 1 }); // j401, j1, j2
    const v = await step(t, { ...to, mode: 'dual' }, 'verify')();
    expect(v.r.ok).toBe(true);
    expect(v.r.results[0]!.targetCount).toBe(s0);
    // reads from the new layout while still writing both
    const readNew = await opened(t, { ...to, mode: 'dual', readFrom: 'new' });
    const a = await dual.index.search({ q: 'nurse', facets: ['kind'], limit: 100 });
    const b = await readNew.index.search({ q: 'nurse', facets: ['kind'], limit: 100 });
    expect(b.total).toBe(a.total);
    expect(b.facets).toEqual(a.facets);
    expect(b.hits.map((h) => h.id).sort()).toEqual(a.hits.map((h) => h.id).sort());
    const cmp = await moveCompare(readNew, [{ q: 'job', sort: [{ field: 'n', dir: 'desc' }], limit: 30 }]);
    expect(cmp.ok).toBe(true);
    expect((await moveSample(readNew, 20)).ok).toBe(true);
    // new only: the old shard 0 is no longer written
    const live = await opened(t, { ...to, mode: 'new' });
    await live.index.upsert([job(403)]);
    expect((await dual.move!.pairs[0]!.pair.source.get(['j403'])).length).toBe(0);
    expect((await live.index.get(['j403'])).length).toBe(1);
    expect((await moveStatus(live)).mode).toBe('new');
  });

  it('reshards 2 → 4 in place: copy the moving halves, dual, verify, switch, prune', async () => {
    const t = 'reshard';
    const to = { d1: ['SHARD_0', 'SHARD_1', 'MOVE_0', 'MOVE_1'] };
    const off = await opened(t, { ...to, mode: 'off' });
    expect(off.move!.pairs.map((p) => [p.source, p.target])).toEqual([
      [0, 2],
      [1, 3],
    ]);
    expect(off.move!.prune.map((p) => p.shard)).toEqual([0, 1]);
    await off.index.upsert(range(1, 300).map((i) => job(i)));
    await step(t, { ...to, mode: 'off' }, 'copy')();
    const dual = await opened(t, { ...to, mode: 'dual' });
    await dual.index.upsert([job(301), job(5, ' changed')]);
    await dual.index.remove(['j6']);
    await step(t, { ...to, mode: 'dual' }, 'reconcile')();
    expect((await step(t, { ...to, mode: 'dual' }, 'verify')()).r.ok).toBe(true);
    const live = await opened(t, { ...to, mode: 'new' });
    const pruned = await step(t, { ...to, mode: 'new' }, 'prune')();
    expect(pruned.r.results.map((r) => r.shard)).toEqual([0, 1]);
    expect(pruned.r.results.reduce((n, r) => n + r.totals.removed, 0)).toBeGreaterThan(100);
    expect(await live.index.count()).toBe(300);
    const all = await live.index.search({ q: 'job', limit: 100, facets: ['kind'] });
    expect(all.total).toBe(300);
    const nurses = await live.index.search({ q: 'nurse', limit: 100 });
    expect(nurses.total).toBe(60);
    // every document sits on its shard under 4
    for (const p of live.move!.pairs)
      for await (const page of p.pair.target.export(100))
        for (const d of page) expect(shardOf(d.id as string, 4)).toBe(p.target);
  });
});

// The dual-write wrapper keeps the contract over two real platforms: D1 (old) and two Durable Object shards (new).
let n = 0;
for (const readFrom of ['old', 'new'] as const)
  runContract(
    `DualWriteIndex: D1 → 2 Durable Objects (reads ${readFrom})`,
    async (s, docs) => {
      const old = new SqliteIndex<Product>({ driver: d1Driver(E.DB as D1Like), name: `dw${++n}`, schema: s });
      const ns = E.SHARDS as DurableObjectNamespace<SearchShard>;
      const spec = { name: `dwo${n}`, schema: s };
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
      const ix = new DualWriteIndex<Product>({
        old,
        new: new ShardedIndex<Product>({ name: spec.name, schema: s, shards }),
        mode: 'dual',
        readFrom,
      });
      await ix.upsert(docs);
      return ix;
    },
    readFrom === 'new' ? { insertionOrder: false, globalStats: false } : {},
  );
