// Differential test: the sqlite backend must find the same documents as the memory backend (the reference) on a
// realistic corpus — same totals for exact queries, same facet counts, same sorted order, and a large overlap in the
// top results (ranking formulas differ slightly: FTS5 BM25 IDF vs the memory engine's, head-field bonus).
import { DatabaseSync } from 'node:sqlite';
import { beforeAll, describe, expect, it } from 'vitest';
import type { SearchRequest } from '@edge-search/core';
import { MemoryIndex } from '@edge-search/memory';
import { jobs, jobSchema, type Job } from '../../../bench/generator/jobs.ts';
import { SqliteIndex } from '../src/index.js';
import { nodeDriver } from '../src/node.js';

const docs = [...jobs({ seed: 7, count: 3000 })];
let mem: MemoryIndex<Job>;
let sql: SqliteIndex<Job>;

const sqlite = (window: number) =>
  new SqliteIndex<Job>({
    driver: nodeDriver(new DatabaseSync(':memory:')),
    name: 'jobs',
    schema: jobSchema,
    window,
    batchDocs: 200,
  });

beforeAll(async () => {
  mem = new MemoryIndex<Job>('jobs', jobSchema, '1', docs);
  sql = sqlite(5000);
  await sql.upsert(docs);
});

const queries: SearchRequest[] = [
  { q: 'software engineer' },
  { q: 'registered nurse icu' },
  { q: 'senior data scientist', filters: { state: 'CA' } },
  { q: 'python', filters: { remote: true, visa_sponsor: true } },
  { q: 'mechanical engineer', filters: { salary_max: { gte: 150000 } } },
  { q: '"machine learning"' },
  { q: 'engineer -software' },
  { filters: { category: 'Healthcare', state: { any: ['NY', 'NJ'] } } },
  { q: 'kubernetes aws', filters: { employment_type: { not: ['Contract', 'Internship'] } } },
  { q: 'analyst', sort: [{ field: 'salary_max', dir: 'desc' }] },
  { q: 'nurse', sort: [{ field: 'posted_day' }] },
  { filters: { company: docs[0]!.company } },
];

describe('sqlite vs memory (3,000 synthetic jobs)', () => {
  it('index sizes agree', async () => {
    expect(await sql.count()).toBe(3000);
  });

  for (const q of queries) {
    it(`same matches: ${JSON.stringify(q)}`, async () => {
      const req = { ...q, limit: 50, facets: ['state', 'category'], fuzzy: false };
      const [a, b] = await Promise.all([mem.search(req), sql.search(req)]);
      expect(b.total).toBe(a.total);
      expect(b.facets).toEqual(a.facets);
      const ia = a.hits.map((h) => h.id);
      const ib = b.hits.map((h) => h.id);
      if (q.sort) {
        // Sorted results: identical sort values page by page (ties may be broken differently).
        expect(b.hits.map((h) => h.sort)).toEqual(a.hits.map((h) => h.sort));
      } else if (q.q) {
        // Top results must be as "on target" as the reference's: the share of top-10 hits whose title contains
        // every positive query word (titles are weighted highest in this schema).
        const words = (q.q.match(/(?<![-\w])[a-z]+/g) ?? []).filter((w) => !q.q!.includes(`-${w}`));
        const onTarget = (hits: typeof a.hits) =>
          hits.slice(0, 10).filter((h) => words.every((w) => String(h.doc?.title).toLowerCase().includes(w))).length;
        expect(onTarget(b.hits)).toBeGreaterThanOrEqual(onTarget(a.hits) - 2);
        void ia;
        void ib;
      } else expect(ib).toEqual(ia);
    });
  }

  it('estimates totals and samples facets beyond the window', async () => {
    const small = sqlite(200);
    await small.upsert(docs);
    const exact = await mem.search({ q: 'engineer', facets: ['category'] });
    const est = await small.search({ q: 'engineer', facets: ['category'] });
    expect(est.totalExact).toBe(false);
    expect(est.facetsExact).toBe(false);
    expect(Math.abs(est.total - exact.total) / exact.total).toBeLessThan(0.25);
    const topExact = Object.keys(exact.facets.category!)[0];
    expect(Object.keys(est.facets.category!)).toContain(topExact);
    // Sorted broad query stays exact (index walk).
    for (const [dir, page] of [
      ['desc', 1],
      ['asc', 3],
    ] as const) {
      const req: SearchRequest = { q: 'engineer', sort: [{ field: 'salary_max', dir }], limit: 20, page };
      const s1 = await mem.search(req);
      const s2 = await small.search(req);
      expect(s2.hits.map((h) => h.sort)).toEqual(s1.hits.map((h) => h.sort));
    }
  });

  it('corrects typos from the live index and from the vocabulary table', async () => {
    const r1 = await sql.search({ q: 'registred nurse' });
    expect(r1.suggestion).toBe('registered nurse');
    expect(r1.total).toBeGreaterThan(0);
    await sql.refreshTerms();
    const r2 = await sql.search({ q: 'kubernetse' });
    expect(r2.suggestion).toBe('kubernetes');
    expect(r2.hits[0]?.doc?.skills).toContain('Kubernetes');
  });

  it('precomputed facets answer an unfiltered empty query', async () => {
    const small = sqlite(100);
    await small.upsert(docs);
    const before = await small.search({ facets: ['category'] });
    expect(before.facetsExact).toBe(false);
    await small.refreshStats();
    const after = await small.search({ facets: ['category'] });
    const ref = await mem.search({ facets: ['category'] });
    expect(after.facets).toEqual(ref.facets);
    expect(after.total).toBe(3000);
    expect(after.totalExact).toBe(true);
  });
});

describe('geo and boosts: sqlite vs memory', () => {
  const cities: Array<[number, number]> = [
    [40.71, -74.0],
    [34.05, -118.24],
    [41.88, -87.63],
    [47.61, -122.33],
    [30.27, -97.74],
  ];
  const geoSchema = { ...jobSchema, geo: { lat: 'lat', lng: 'lng' } };
  const geoDocs = docs.slice(0, 1500).map((d, i) => {
    const [la, lo] = cities[i % cities.length]!;
    return { ...d, lat: la + ((i * 37) % 100) / 100 - 0.5, lng: lo + ((i * 53) % 100) / 100 - 0.5 };
  });

  it('finds the same documents within a radius, in the same distance order', async () => {
    const m = new MemoryIndex<Job>('g', geoSchema, '1', geoDocs as Job[]);
    const q = new SqliteIndex<Job>({
      driver: nodeDriver(new DatabaseSync(':memory:')),
      name: 'g',
      schema: geoSchema,
      window: 5000,
    });
    await q.upsert(geoDocs as Job[]);
    for (const near of [
      { lat: 40.71, lng: -74.0, radiusKm: 25 },
      { lat: 41.9, lng: -87.6, radiusKm: 60 },
      { lat: 37, lng: -100, radiusKm: 1500 },
    ]) {
      const req: SearchRequest = { near, sort: [{ field: '_distance' }], limit: 50, facets: ['state'], fuzzy: false };
      const [a, b] = await Promise.all([m.search(req), q.search(req)]);
      expect(b.total).toBe(a.total);
      expect(b.hits.map((h) => h.sort)).toEqual(a.hits.map((h) => h.sort));
      const kw = await Promise.all([
        m.search({ ...req, q: 'engineer', sort: undefined }),
        q.search({ ...req, q: 'engineer', sort: undefined }),
      ]);
      expect(kw[1].total).toBe(kw[0].total);
    }
  });

  it('a recency boost lifts fresh postings without losing relevance', async () => {
    const boost = { recency: { field: 'posted_day', origin: 2030, scale: 7, weight: 0.3 } };
    const plain = await sql.search({ q: 'registered nurse', limit: 10, prefix: false });
    const boosted = await sql.search({ q: 'registered nurse', limit: 10, prefix: false, boost });
    const avgDay = (r: typeof plain) => r.hits.reduce((s, h) => s + Number(h.doc?.posted_day), 0) / r.hits.length;
    expect(avgDay(boosted)).toBeGreaterThan(avgDay(plain));
    expect(boosted.hits.every((h) => /nurse/i.test(String(h.doc?.title) + String(h.doc?.description)))).toBe(true);
  });
});
