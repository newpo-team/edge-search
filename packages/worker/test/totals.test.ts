// Extrapolated totals over sparse rowids on Miniflare's D1 (the platform's own rows-read counters).
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { d1Driver, SqliteIndex, type D1Like } from '@edge-search/sqlite';

type Post = { id: string; text: string; kind: string };
const schema = { id: 'id', fields: { text: {} }, filterable: ['kind'], facets: ['kind'] } as const;
const db = (env as unknown as { DB: D1Like }).DB;
const open = (name: string, window = 100) =>
  new SqliteIndex<Post>({ driver: d1Driver(db), name, schema: schema as never, window });
const posts = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, k) => {
    const i = from + k;
    return { id: `p${i}`, text: `alpha post ${i}${i % 4 === 0 ? ' beta' : ''}`, kind: `k${i % 3}` };
  });

describe('sqlite on D1: totals over sparse rowids', () => {
  it('extrapolates over documents after refreshStats(), with no extra rows read per search', async () => {
    const ix = open('sparse');
    await ix.upsert(posts(1, 4000));
    const gone: string[] = [];
    for (let i = 1; i <= 2000; i++) if (i % 3 !== 0) gone.push(`p${i}`);
    await ix.remove(gone); // 2,666 documents over 4,000 rowids
    const truth = await open('sparse', 100_000).search({ q: 'beta' });
    expect(truth.total).toBe(666);

    const q = { q: 'beta', facets: ['kind'] };
    const first = await ix.search(q); // asks for the (absent) histogram
    const steadyBefore = await ix.search(q);
    expect(steadyBefore.total).toBeGreaterThan(950); // rowid span: 1.5× too high

    await ix.refreshStats();
    await ix.search(q); // learns of the refresh
    const firstAfter = await ix.search(q); // reads the histogram (one meta row)
    const steadyAfter = await ix.search(q);
    expect(Math.abs(steadyAfter.total - 666) / 666).toBeLessThan(0.02);
    expect(steadyAfter.totalExact).toBe(false);
    // Once the histogram is cached, a search runs the same statements as before the fix. Control: the same index
    // without the histogram row (as refreshed by an older release) reads exactly as many rows.
    await db.batch([
      (db.prepare as (s: string) => { bind(): unknown })(`DELETE FROM sparse_meta WHERE key = 'density'`).bind(),
    ]);
    const control = open('sparse');
    await control.search(q);
    const controlSteady = await control.search(q);
    expect(controlSteady.total).toBe(steadyBefore.total);
    expect(steadyAfter.meta?.rowsRead).toBe(controlSteady.meta?.rowsRead);
    // +1 row on the one search per isolate and refresh that reads the histogram
    expect(steadyBefore.meta?.rowsRead).toBeLessThanOrEqual(steadyAfter.meta!.rowsRead!); // (facets_at now exists)
    expect(firstAfter.meta!.rowsRead! - steadyAfter.meta!.rowsRead!).toBeLessThanOrEqual(1);
    expect(first.meta!.rowsRead! - steadyBefore.meta!.rowsRead!).toBeLessThanOrEqual(1);
  });
});
