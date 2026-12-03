import { DatabaseSync } from 'node:sqlite';
import { beforeAll, describe, expect, it } from 'vitest';
import type { SearchIndex, SearchRequest } from '@edge-search/core';
import { runContract, schema as productSchema, type Product } from '@edge-search/core/testing';
import { MemoryIndex } from '@edge-search/memory';
import { SqliteIndex } from '@edge-search/sqlite';
import { nodeDriver } from '@edge-search/sqlite/node';
import { jobs, jobSchema, type Job } from '../../../bench/generator/jobs.ts';
import { ShardedIndex, type Shard } from '../src/index.js';

runContract(
  'sharded (3 × memory)',
  async (s, docs) => {
    const ix = new ShardedIndex<Product>({
      name: 't',
      schema: s,
      shards: [0, 1, 2].map((i) => new MemoryIndex('t' + i, s)),
    });
    await ix.upsert(docs);
    return ix;
  },
  { insertionOrder: false, globalStats: false },
);

runContract(
  'sharded (4 × sqlite)',
  async (s, docs) => {
    const shards = [0, 1, 2, 3].map(
      () => new SqliteIndex<Product>({ driver: nodeDriver(new DatabaseSync(':memory:')), name: 't', schema: s }),
    );
    const ix = new ShardedIndex<Product>({ name: 't', schema: s, shards });
    await ix.upsert(docs);
    return ix;
  },
  { insertionOrder: false, globalStats: false },
);

const docs = [...jobs({ seed: 3, count: 4000 })];
const sqlite = () =>
  new SqliteIndex<Job>({
    driver: nodeDriver(new DatabaseSync(':memory:')),
    name: 'jobs',
    schema: jobSchema,
    window: 10000,
  });
let single: SqliteIndex<Job>;
let sharded: ShardedIndex<Job>;

beforeAll(async () => {
  single = sqlite();
  await single.upsert(docs);
  sharded = new ShardedIndex<Job>({ name: 'jobs', schema: jobSchema, shards: [0, 1, 2, 3].map(sqlite) });
  await sharded.upsert(docs);
});

describe('sharded vs single sqlite (4,000 jobs, 4 shards)', () => {
  it('routes evenly', async () => {
    const counts = await Promise.all(
      [0, 1, 2, 3].map(async (i) => (sharded as unknown as { shards: Shard[] }).shards[i]!.count()),
    );
    for (const c of counts) expect(Math.abs(c - 1000)).toBeLessThan(120);
    expect(await sharded.count()).toBe(4000);
    const got = await sharded.get([docs[5]!.id, 'nope', docs[9]!.id]);
    expect(got.map((d) => d.id)).toEqual([docs[5]!.id, docs[9]!.id]);
  });

  const cases: SearchRequest[] = [
    { q: 'software engineer', facets: ['state', 'category'] },
    { q: 'nurse', filters: { state: { any: ['NY', 'CA'] } }, facets: ['employment_type'] },
    { filters: { category: 'Finance' }, sort: [{ field: 'salary_max', dir: 'desc' }] },
    { q: 'python', sort: [{ field: 'posted_day' }] },
  ];
  for (const c of cases)
    it(`same totals, facets and sorted order: ${JSON.stringify(c)}`, async () => {
      const [a, b] = await Promise.all([single.search({ ...c, limit: 30 }), sharded.search({ ...c, limit: 30 })]);
      expect(b.total).toBe(a.total);
      expect(b.facets).toEqual(a.facets);
      if (c.sort) expect(b.hits.map((h) => h.sort)).toEqual(a.hits.map((h) => h.sort));
      else {
        // Local BM25 statistics ≈ global: the sharded top 10 is as on-target (title has every word) as the single
        // index's, and the top scores are close.
        const words = c.q!.split(' ');
        const onTarget = (r: typeof a) =>
          r.hits.slice(0, 10).filter((h) => words.every((w) => h.doc!.title.toLowerCase().includes(w))).length;
        expect(onTarget(b)).toBeGreaterThanOrEqual(onTarget(a) - 1);
        expect(Math.abs(b.hits[0]!.score - a.hits[0]!.score) / a.hits[0]!.score).toBeLessThan(0.15);
      }
    });

  it('pages through every match with cursors, no duplicates, at any depth', async () => {
    for (const req of [{ q: 'analyst' }, { q: 'engineer', sort: [{ field: 'salary_max', dir: 'desc' as const }] }]) {
      const ids: string[] = [];
      let cursor: string | undefined;
      let total = 0;
      for (let i = 0; i < 500; i++) {
        const r = await sharded.search({ ...req, limit: 37, cursor });
        total = r.total;
        ids.push(...r.hits.map((h) => h.id));
        if (!r.cursor) break;
        cursor = r.cursor;
      }
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids.length).toBe(total);
    }
  });

  it('page numbers match a single index for sorted queries', async () => {
    const req: SearchRequest = {
      q: 'engineer',
      sort: [{ field: 'salary_max' }, { field: 'posted_day' }],
      limit: 20,
      page: 4,
    };
    const [a, b] = await Promise.all([single.search(req), sharded.search(req)]);
    expect(b.hits.map((h) => h.sort)).toEqual(a.hits.map((h) => h.sort));
  });
});

describe('failures', () => {
  const broken = (mode: 'throw' | 'hang'): Shard<Product> => ({
    upsert: async () => ({ count: 0 }),
    remove: async () => ({ count: 0 }),
    get: async () => [],
    count: async () => 0,
    search: () => (mode === 'throw' ? Promise.reject(new Error('boom')) : new Promise(() => {})),
  });
  const good = () =>
    new MemoryIndex<Product>('g', productSchema, '1', [
      { id: 'a', name: 'Alpha', title: 'alpha tool', tags: [], description: '', category: 'x', rank: 1 },
    ]);

  it('returns partial results when a shard fails or times out', async () => {
    const ix = new ShardedIndex<Product>({
      name: 't',
      schema: productSchema,
      shards: [good(), broken('throw'), broken('hang')],
      timeoutMs: 50,
    });
    const r = await ix.search({ q: 'alpha' });
    expect(r.partial).toBe(true);
    expect(r.totalExact).toBe(false);
    expect(r.hits.map((h) => h.id)).toEqual(['a']);
    expect(r.meta?.shards?.map((s) => s.ok)).toEqual([true, false, false]);
    expect(r.meta?.shards?.[2]?.error).toMatch(/timed out/);
  });

  it('throws instead when partial results are not allowed', async () => {
    const ix = new ShardedIndex<Product>({
      name: 't',
      schema: productSchema,
      shards: [good(), broken('throw')],
      allowPartial: false,
    });
    await expect(ix.search({ q: 'alpha' })).rejects.toThrow(/shard 1 failed/);
  });

  it('merges with reciprocal rank fusion on request', async () => {
    const shards: SearchIndex<Product>[] = [good(), good()];
    const ix = new ShardedIndex<Product>({ name: 't', schema: productSchema, shards, merge: 'rrf' });
    const r = await ix.search({ q: 'alpha' });
    expect(r.hits).toHaveLength(2);
    expect(r.hits[0]!.score).toBeGreaterThan(0);
  });
});

describe('boosted cursors (regression: page 2 repeated page 1)', () => {
  const T = Date.now();
  const docs2 = [...jobs({ seed: 5, count: 3000 })].map((d, i) => ({ ...d, posted_ms: T - (i % 97) * 3_600_000 }));
  const schema2 = {
    ...jobSchema,
    sortable: [...jobSchema.sortable, 'posted_ms'],
    ranking: {
      recency: { field: 'posted_ms', scale: 86_400_000 * 3, weight: 0.3 },
      numeric: [{ field: 'salary_max', modifier: 'log1p' as const, factor: 0.02, max: 0.3 }],
    },
  };
  type J2 = Job & { posted_ms: number };
  const walk = async (ix: ShardedIndex<J2>, limit: number, pages: number) => {
    const ids: string[] = [];
    const scores: number[] = [];
    let cursor: string | undefined;
    let ended = false;
    for (let i = 0; i < pages; i++) {
      await new Promise((r) => setTimeout(r, 10)); // "now" moves between pages
      const r: Awaited<ReturnType<typeof ix.search>> = await ix.search({ q: 'engineer', limit, cursor, fields: [] });
      ids.push(...r.hits.map((h) => h.id));
      scores.push(...r.hits.map((h) => h.score));
      if (!r.cursor) {
        ended = true;
        break;
      }
      cursor = r.cursor;
    }
    return { ids, scores, ended };
  };

  for (const kind of ['sqlite', 'memory'] as const)
    it(`${kind} shards: 6 pages without repeats or gaps, scores non-increasing`, async () => {
      const mk = () =>
        kind === 'sqlite'
          ? new SqliteIndex<J2>({ driver: nodeDriver(new DatabaseSync(':memory:')), name: 'j', schema: schema2 })
          : new MemoryIndex<J2>('j', schema2);
      const ix = new ShardedIndex<J2>({ name: 'j', schema: schema2, shards: [mk(), mk(), mk()] });
      await ix.upsert(docs2);
      const w = await walk(ix, 20, 6);
      expect(w.ids).toHaveLength(120);
      expect(new Set(w.ids).size).toBe(120);
      expect([...w.scores].sort((a, b) => b - a)).toEqual(w.scores);
      // Same set as one big page (no gaps).
      const one = (await ix.search({ q: 'engineer', limit: 120, fields: [] })).hits.map((h) => h.id);
      expect(new Set(w.ids)).toEqual(new Set(one));
    });

  it('sqlite: the re-scoring window is fixed for the walk and paging ends cleanly when it is used up', async () => {
    const s2 = { ...schema2, ranking: { ...schema2.ranking, depth: 30 } };
    const mk = () => new SqliteIndex<J2>({ driver: nodeDriver(new DatabaseSync(':memory:')), name: 'j', schema: s2 });
    const ix = new ShardedIndex<J2>({ name: 'j', schema: s2, shards: [mk(), mk(), mk()] });
    await ix.upsert(docs2);
    const w = await walk(ix, 7, 40);
    expect(w.ended).toBe(true);
    expect(w.ids).toHaveLength(90); // 3 shards × depth 30
    expect(new Set(w.ids).size).toBe(90);
    expect([...w.scores].sort((a, b) => b - a)).toEqual(w.scores);
  });
});

describe('collapse across shards', () => {
  it('merges groups of the same value from several shards, summing counts', async () => {
    const shards = [0, 1, 2].map((i) => new MemoryIndex<Product>('c' + i, productSchema));
    const ix = new ShardedIndex<Product>({ name: 'c', schema: productSchema, shards });
    const many = Array.from({ length: 60 }, (_, i) => ({
      id: `v${i}`,
      name: `Clip ${i}`,
      title: 'video clip',
      tags: [],
      description: '',
      category: `video${i % 4}`,
      rank: i,
    }));
    await ix.upsert(many);
    expect(new Set(many.filter((d) => d.category === 'video0').map((d) => ix.shardOf(d.id))).size).toBeGreaterThan(1);
    const r = await ix.search({ q: 'clip', collapse: { field: 'category' }, sort: [{ field: 'rank' }] });
    expect(r.hits.map((h) => h.id)).toEqual(['v0', 'v1', 'v2', 'v3']);
    expect(r.hits.map((h) => h.group)).toEqual([0, 1, 2, 3].map((i) => ({ value: `video${i}`, count: 15 })));
    expect(r).toMatchObject({ total: 4, totalExact: true, collapseExact: true });
    expect(r.meta?.matches).toBe(60);
    const p1 = await ix.search({ q: 'clip', collapse: { field: 'category' }, sort: [{ field: 'rank' }], limit: 3 });
    const p2 = await ix.search({
      q: 'clip',
      collapse: { field: 'category' },
      sort: [{ field: 'rank' }],
      limit: 3,
      cursor: p1.cursor!,
    });
    expect(p2.hits.map((h) => h.id)).toEqual(['v3']);
    expect(p2.cursor).toBeNull();
  });
});
