import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { products, runContract, schema, type Product } from '@edge-search/core/testing';
import { SqliteIndex } from '../src/index.js';
import { nodeDriver } from '../src/node.js';

let db = new DatabaseSync(':memory:');
const open = (window?: number, d = (db = new DatabaseSync(':memory:'))) =>
  new SqliteIndex<Product>({ driver: nodeDriver(d), name: 'test', schema, window });

runContract('sqlite (node:sqlite)', async (_s, docs) => {
  const ix = open();
  await ix.upsert(docs);
  return ix;
});

// The same contract with a tiny window: every query is "broad", exercising estimates, sampled facets, broad sorts.
runContract('sqlite, window 2', async (_s, docs) => {
  const ix = open(2);
  await ix.upsert(docs);
  return ix;
});

describe('precomputed facets', () => {
  it('a small index keeps counting facets in the window after refreshStats()', async () => {
    const ix = open();
    await ix.upsert(products);
    await ix.refreshStats();
    const first = await ix.search({ facets: ['category'] });
    const again = await ix.search({ facets: ['category'] }); // statsKnown is learned from the first response
    expect(first.facets.category).toEqual({ generator: 5, editor: 1 });
    expect(again.facets).toEqual(first.facets);
    expect(again.facetsExact).toBe(true);
  });
});

describe('first-letter typos', () => {
  it('corrects substituted and dropped first letters from the refreshed vocabulary', async () => {
    const ix = open();
    await ix.upsert([...products, ...products.map((p) => ({ ...p, id: `${p.id}-2` }))]); // df ≥ 2 for refreshTerms
    expect((await ix.search({ q: 'gunway' })).total).toBe(0); // not refreshed: only swaps / insertions
    await ix.refreshTerms();
    const sub = await ix.search({ q: 'gunway' });
    expect(sub.hits[0]?.id).toMatch(/^runway/);
    expect(sub.suggestion).toBe('runway');
    expect((await ix.search({ q: 'ynthesia' })).suggestion).toBe('synthesia');
    expect(sub.meta?.roundTrips).toBe(4); // vocabulary check, same-letter candidates, first-letter candidates, re-run
    // A same-first-letter correction wins without the extra round trip.
    expect((await ix.search({ q: 'synthsia' })).meta?.roundTrips).toBe(3);
    const off = new SqliteIndex<Product>({ driver: nodeDriver(db), name: 'test', schema, firstLetterTypos: false });
    expect((await off.search({ q: 'gunway' })).total).toBe(0);
  });

  it('migrates a format-1 vocabulary table in place', async () => {
    const d = new DatabaseSync(':memory:');
    const old = open(undefined, d);
    await old.upsert(products);
    // Downgrade to the format-1 layout: no lead2 column.
    d.exec(
      `DROP INDEX test_terms_lead2; ALTER TABLE test_terms DROP COLUMN lead2; UPDATE test_meta SET value = 1 WHERE key = 'format'`,
    );
    const ix = open(undefined, d);
    await ix.upsert(products.map((p) => ({ ...p, id: `${p.id}-2` })));
    await ix.refreshTerms();
    expect((await ix.search({ q: 'gunway' })).suggestion).toBe('runway');
    const fmt = d.prepare(`SELECT value FROM test_meta WHERE key = 'format'`).all() as Array<{ value: number }>;
    expect(Number(fmt[0]!.value)).toBe(2);
  });
});

describe('collapse beyond the candidate window', () => {
  const many = Array.from({ length: 300 }, (_, i) => ({
    ...products[0]!,
    id: `p${i}`,
    name: `Item ${i}`,
    category: `c${i % 30}`,
  }));

  it('flags groups built from a window and walks every group with cursors', async () => {
    const ix = open();
    await ix.upsert(many);
    const small = await ix.search({ collapse: { field: 'category', depth: 20 }, limit: 50 });
    expect(small.collapseExact).toBe(false);
    expect(small.totalExact).toBe(false);
    expect(small.hits).toHaveLength(20); // 20 candidates, one per group
    expect(small.hits.every((h) => h.group?.count === 1)).toBe(true); // lower bounds
    expect(small.cursor).not.toBeNull();
    // Default depth (200): the cursor walk still sees each group exactly once.
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 20; i++) {
      const r: Awaited<ReturnType<typeof ix.search>> = await ix.search({
        collapse: { field: 'category' },
        limit: 7,
        cursor,
      });
      seen.push(...r.hits.map((h) => h.group!.value!));
      for (const h of r.hits) expect(h.group?.count).toBeLessThanOrEqual(10); // 200 candidates of 300: lower bounds
      if (!r.cursor) break;
      cursor = r.cursor;
    }
    expect(seen).toHaveLength(30);
    expect(new Set(seen).size).toBe(30);
    const all = await ix.search({ collapse: { field: 'category', depth: 400 } });
    expect(all).toMatchObject({ total: 30, totalExact: true, collapseExact: true });
    expect(all.hits.every((h) => h.group?.count === 10)).toBe(true);
  });
});
