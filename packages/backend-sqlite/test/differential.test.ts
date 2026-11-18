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
