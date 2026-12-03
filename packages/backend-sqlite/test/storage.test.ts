import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { products, schema, type Product } from '@edge-search/core/testing';
import { SqliteIndex, type SqliteIndexOptions } from '../src/index.js';
import { nodeDriver } from '../src/node.js';

const make = (db: DatabaseSync, o: Partial<SqliteIndexOptions<Product>> = {}) =>
  new SqliteIndex<Product>({ driver: nodeDriver(db), name: 'p', schema, ...o });

describe('sqlite storage', () => {
  it('chunks large writes and dedupes ids within a call (last wins)', async () => {
    const db = new DatabaseSync(':memory:');
    const ix = make(db, { batchDocs: 7, batchBytes: 2000, chunksPerTrip: 2 });
    const many = Array.from({ length: 250 }, (_, i) => ({ ...products[i % products.length]!, id: `p${i}` }));
    const r = await ix.upsert([...many, { ...many[0]!, name: 'Replaced' }]);
    expect(r.count).toBe(250);
    expect(await ix.count()).toBe(250);
    expect((await ix.get(['p0']))[0]?.name).toBe('Replaced');
    // Re-upserting the same ids doesn't change the count, and the index follows the new content.
    await ix.upsert(many.slice(0, 10).map((d) => ({ ...d, title: 'zebra crossing' })));
    expect(await ix.count()).toBe(250);
    expect((await ix.search({ q: 'zebra' })).total).toBe(10);
    const del = await ix.remove(['p1', 'p2', 'p2', 'missing']);
    expect(del.count).toBe(2);
    expect(await ix.count()).toBe(248);
    expect((await ix.search({ q: 'zebra' })).total).toBe(8);
  });

  it('serializes one round trip at a time (bounded memory for large upserts)', async () => {
    const db = new DatabaseSync(':memory:');
    const driver = nodeDriver(db);
    const events: string[] = [];
    let maxTripBytes = 0;
    const ix = new SqliteIndex<Product>({
      driver: {
        ...driver,
        batch: (stmts) => {
          const bytes = stmts.reduce(
            (n, st) => n + (st.params ?? []).reduce<number>((m, p) => m + String(p).length, 0),
            0,
          );
          if (stmts.some((st) => st.sql.startsWith('INSERT INTO'))) {
            events.push('trip');
            maxTripBytes = Math.max(maxTripBytes, bytes);
          }
          return driver.batch(stmts);
        },
      },
      name: 'p',
      schema,
      batchDocs: 10,
      batchBytes: 4000,
      chunksPerTrip: 2,
    });
    await ix.count(); // create tables first
    const tokens = (ix as unknown as { tokens: (d: unknown) => unknown }).tokens.bind(ix);
    (ix as unknown as { tokens: (d: unknown) => unknown }).tokens = (d) => (events.push('doc'), tokens(d));
    const many = Array.from({ length: 400 }, (_, i) => ({ ...products[i % products.length]!, id: `p${i}` }));
    expect((await ix.upsert(many)).count).toBe(400);
    expect(await ix.count()).toBe(400);
    // trips are sent while later documents are still to be serialized, each ≤ chunksPerTrip × ~2 × batchBytes
    expect(events.indexOf('trip')).toBeLessThan(events.lastIndexOf('doc'));
    expect(events.filter((e) => e === 'trip').length).toBeGreaterThanOrEqual(20);
    expect(maxTripBytes).toBeLessThan(2 * 2 * 4000 + 2000);
  });

  it('rankWindow ranks broad queries among the most recent documents; sortScanLimit falls back to a window sort', async () => {
    // window 1: 'video' is a broad query (more matches than the window), so rankWindow applies
    const ix = make(new DatabaseSync(':memory:'), { rankWindow: 2, window: 1 });
    await ix.upsert(products);
    const r = await ix.search({ q: 'video', limit: 1 });
    expect(r.hits.map((h) => h.id)).toEqual(['kling']);
    expect(r.meta?.rankWindowed).toBe(true);
    // a narrow query (≤ window matches) is ranked in full
    const narrow = make(new DatabaseSync(':memory:'), { rankWindow: 2 });
    await narrow.upsert(products);
    expect((await narrow.search({ q: 'video' })).hits.length).toBe((await narrow.search({ q: 'video' })).total);
    const small = make(new DatabaseSync(':memory:'), { window: 2, sortScanLimit: 2 });
    await small.upsert(products);
    const s = await small.search({ q: 'video', sort: [{ field: 'rank' }] });
    expect(s.meta?.sortExact).toBe(false);
    expect(s.hits.length).toBeGreaterThan(0);
  });

  it('pages with a cursor through a NULL value of a first sort key that is not the last key', async () => {
    type R = { id: string; text: string; a: number | null; b: number };
    const ix = new SqliteIndex<R>({
      driver: nodeDriver(new DatabaseSync(':memory:')),
      name: 'r',
      schema: { id: 'id', fields: { text: {} }, sortable: ['a', 'b'] },
    });
    await ix.upsert(Array.from({ length: 6 }, (_, i) => ({ id: `r${i}`, text: 'x', a: i < 3 ? 1 : null, b: i })));
    const ids: string[] = [];
    let cursor: string | undefined;
    do {
      const r = await ix.search({ sort: [{ field: 'b' }, { field: 'a' }], limit: 2, cursor });
      ids.push(...r.hits.map((h) => h.id));
      cursor = r.cursor ?? undefined;
    } while (cursor);
    expect(ids).toEqual(['r0', 'r1', 'r2', 'r3', 'r4', 'r5']);
    // a cursor whose second key is NULL (it used to bind one parameter too many)
    const p1 = await ix.search({ sort: [{ field: 'a' }, { field: 'b' }], limit: 4 });
    const p2 = await ix.search({ sort: [{ field: 'a' }, { field: 'b' }], limit: 4, cursor: p1.cursor! });
    expect([...p1.hits, ...p2.hits].map((h) => h.id)).toEqual(['r0', 'r1', 'r2', 'r3', 'r4', 'r5']);
  });

  it('completes only prefixes of at least minPrefixLength letters', async () => {
    const ix = make(new DatabaseSync(':memory:'), { minPrefixLength: 3 });
    await ix.upsert(products);
    expect((await ix.search({ q: 'he' })).total).toBe(0);
    expect((await ix.search({ q: 'hey' })).hits[0]?.id).toBe('heygen');
  });

  it('exports every document in insertion order', async () => {
    const ix = make(new DatabaseSync(':memory:'));
    await ix.upsert(products);
    const out: string[] = [];
    for await (const page of ix.export(4)) out.push(...page.map((d) => d.id));
    expect(out).toEqual(products.map((p) => p.id));
  });

  it('adds a sortable field in place and backfills it from stored bodies', async () => {
    const db = new DatabaseSync(':memory:');
    const a = make(db);
    await a.upsert(products);
    const b = new SqliteIndex<Product>({
      driver: nodeDriver(db),
      name: 'p',
      schema: { ...schema, sortable: [...schema.sortable!, 'category'] },
    });
    const r = await b.search({ sort: [{ field: 'category' }, { field: 'rank' }], limit: 2 });
    expect(r.hits.map((h) => h.id)).toEqual(['descript', 'heygen']);
  });

  it('refuses a text-field change unless asked to reindex, then reindexes', async () => {
    const db = new DatabaseSync(':memory:');
    await make(db).upsert(products);
    const changed = { ...schema, fields: { name: { weight: 5 }, description: { weight: 1 } } };
    const strict = new SqliteIndex<Product>({ driver: nodeDriver(db), name: 'p', schema: changed });
    await expect(strict.search({ q: 'x' })).rejects.toThrow(/reindex/);
    const ok = new SqliteIndex<Product>({
      driver: nodeDriver(db),
      name: 'p',
      schema: changed,
      onSchemaChange: 'reindex',
    });
    // 'spokesperson' was only in the old title field.
    expect((await ok.search({ q: 'spokesperson' })).total).toBe(0);
    expect((await ok.search({ q: 'translation' })).hits[0]?.id).toBe('heygen');
  });

  it('keeps several indexes in one database', async () => {
    const db = new DatabaseSync(':memory:');
    const a = make(db);
    const b = new SqliteIndex<Product>({ driver: nodeDriver(db), name: 'other', schema });
    await a.upsert(products);
    await b.upsert(products.slice(0, 1));
    expect(await a.count()).toBe(6);
    expect(await b.count()).toBe(1);
  });

  it('reports stats and validates names', async () => {
    const ix = make(new DatabaseSync(':memory:'));
    await ix.upsert(products);
    const s = await ix.stats();
    expect(s.docs).toBe(6);
    expect(s.bytes).toBeGreaterThan(0);
    expect(
      () => new SqliteIndex({ driver: nodeDriver(new DatabaseSync(':memory:')), name: 'bad-name', schema }),
    ).toThrow(/index name/);
  });
});

describe('sqlite rankWindow over sparse rowids', () => {
  type Note = { id: string; text: string };
  const notes = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ id: `n${i + 1}`, text: `alpha note ${i + 1}${i < 2 ? ' omega' : ''}` }));
  const open = (db: DatabaseSync, o: Partial<SqliteIndexOptions<Note>> = {}) =>
    new SqliteIndex<Note>({ driver: nodeDriver(db), name: 'n', schema: { id: 'id', fields: { text: {} } }, ...o });

  it('counts the window in documents, not rowids, after deletes left gaps', async () => {
    const ix = open(new DatabaseSync(':memory:'), { rankWindow: 10, window: 2 });
    await ix.upsert(notes(40)); // rids 1..40
    await ix.remove(Array.from({ length: 10 }, (_, i) => `n${21 + 2 * i}`)); // rids 21, 23, …, 39: 30 docs left
    const newest = ['n22', 'n24', 'n26', 'n28', 'n30', 'n32', 'n34', 'n36', 'n38', 'n40'];
    // Before any refresh the boundary is estimated from the rowid density; a short page is re-ranked in full.
    const est = await ix.search({ q: 'alpha', limit: 10 });
    expect(est.totalExact).toBe(false); // window 2: total is estimated
    expect(est.hits.length).toBe(10);
    // After refreshRankWindow() the window holds exactly the 10 newest documents (max(rid) − 10 held only 5).
    expect((await ix.refreshRankWindow()).floor).toBe(21);
    const r = await ix.search({ q: 'alpha', limit: 10 });
    expect(r.meta?.rankWindowed).toBe(true);
    expect(r.hits.map((h) => h.id).sort()).toEqual([...newest].sort());
    // refreshStats() refreshes the boundary too
    await ix.upsert([{ id: 'n41', text: 'alpha note 41' }]);
    await ix.refreshStats();
    const after = await ix.search({ q: 'alpha', limit: 10 });
    expect(after.hits.map((h) => h.id)).toContain('n41');
    expect(after.hits.map((h) => h.id)).not.toContain('n22');
  });

  it('ranks narrow queries in full: old documents stay reachable', async () => {
    const ix = open(new DatabaseSync(':memory:'), { rankWindow: 5, window: 10 });
    await ix.upsert(notes(40));
    await ix.refreshRankWindow();
    const r = await ix.search({ q: 'omega' }); // only in n1, n2 — far below the window
    expect(r.hits.map((h) => h.id).sort()).toEqual(['n1', 'n2']);
    expect(r.meta?.rankWindowed).toBeUndefined();
    // a broad query whose window can't fill the page is ranked in full rather than returning a short page
    const p = await ix.search({ q: 'alpha', limit: 20 });
    expect(p.hits.length).toBe(20);
  });
});

describe('sqlite boosts and geo', () => {
  it('re-scores only the top `depth` BM25 candidates, and combines with rankWindow', async () => {
    const ix = make(new DatabaseSync(':memory:'));
    await ix.upsert(products);
    const recency = { field: 'updated', origin: 300, scale: 10, decay: 0.1, weight: 1 };
    const full = await ix.search({ q: 'video', boost: { recency } });
    expect(full.hits[0]?.id).toBe('heygen');
    const shallow = await ix.search({ q: 'video', boost: { recency, depth: 1 }, limit: 1 });
    const plainTop = (await ix.search({ q: 'video', limit: 1 })).hits[0]?.id;
    expect(shallow.hits[0]?.id).toBe(plainTop); // only the BM25 #1 was a candidate
    const windowed = make(new DatabaseSync(':memory:'), { rankWindow: 3, window: 1 });
    await windowed.upsert(products);
    const w = await windowed.search({ q: 'video', boost: { recency }, limit: 1 });
    expect(w.meta?.rankWindowed).toBe(true);
    expect(w.hits.every((h) => ['runway', 'descript', 'avatar-studio', 'kling'].includes(h.id))).toBe(true);
  });

  it('pre-filters `near` with geohash cell tokens and needs a reindex when geo is added', async () => {
    const db = new DatabaseSync(':memory:');
    const noGeo = { ...schema, geo: undefined };
    await new SqliteIndex<Product>({ driver: nodeDriver(db), name: 'g', schema: noGeo }).upsert(products);
    const strict = new SqliteIndex<Product>({ driver: nodeDriver(db), name: 'g', schema });
    await expect(strict.search({ q: 'x' })).rejects.toThrow(/reindex/);
    const ix = new SqliteIndex<Product>({ driver: nodeDriver(db), name: 'g', schema, onSchemaChange: 'reindex' });
    const r = await ix.search({ near: { lat: 40.7128, lng: -74.006, radiusKm: 50 } });
    expect(r.hits.map((h) => h.id).sort()).toEqual(['avatar-studio', 'runway']);
    expect(r.meta?.rowsRead).toBeLessThan(40);
  });
});

describe('sqlite extrapolated totals over sparse rowids', () => {
  type Post = { id: string; text: string; kind: string };
  const schemaP = { id: 'id', fields: { text: {} }, filterable: ['kind'], facets: ['kind'] } as const;
  const open = (db: DatabaseSync, o: Partial<SqliteIndexOptions<Post>> = {}) =>
    new SqliteIndex<Post>({ driver: nodeDriver(db), name: 's', schema: schemaP as never, window: 100, ...o });
  // 4,000 posts; every 4th mentions 'beta'. Two thirds of the older half are deleted (rowids 1–2,000), as when old
  // listings expire: 2,666 documents over 4,000 rowids (1.5×, like a long-lived shard with churn).
  const posts = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, k) => {
      const i = from + k;
      return {
        id: `p${i}`,
        text: `alpha post ${i}${i % 4 === 0 ? ' beta' : ''}${i % 20 === 0 ? ' gamma' : ''}`,
        kind: `k${i % 3}`,
      };
    });

  it('extrapolates over documents, not rowids, once refreshStats() stored the histogram', async () => {
    const db = new DatabaseSync(':memory:');
    const ix = open(db);
    for (let i = 1; i <= 4000; i += 1000) await ix.upsert(posts(i, i + 999));
    const gone: string[] = [];
    for (let i = 1; i <= 2000; i++) if (i % 3 !== 0) gone.push(`p${i}`);
    await ix.remove(gone);
    expect(await ix.count()).toBe(2666);
    const truth = await open(db, { window: 100_000 }).search({ q: 'beta', facets: ['kind'] });
    expect(truth.totalExact).toBe(true);
    expect(truth.total).toBe(666);

    // Before any refresh: the rowid density over the whole range (uniform), as before — 1.5× too high here.
    const before = await ix.search({ q: 'beta', facets: ['kind'] });
    expect(before.totalExact).toBe(false);
    expect(before.facetsExact).toBe(false);
    expect(before.total).toBeGreaterThan(950); // 997 (truth: 666)

    await ix.refreshStats();
    // This instance learns of the refresh from its next search's meta and reads the histogram on the one after.
    await ix.search({ q: 'beta' });
    const after = await ix.search({ q: 'beta', facets: ['kind'] });
    expect(after.totalExact).toBe(false);
    expect(after.facetsExact).toBe(false);
    expect(Math.abs(after.total - 666) / 666).toBeLessThan(0.02);
    const kinds = Object.values(after.facets.kind!).reduce((a, b) => a + b, 0);
    expect(Math.abs(kinds - after.total) / after.total).toBeLessThan(0.02); // facets scale by the same factor
    // the cached histogram costs nothing on later searches: the same statement as before the refresh
    const again = await ix.search({ q: 'beta', facets: ['kind'] });
    expect(again.total).toBe(after.total);

    // Inserted after the refresh: new rowids above the histogram count as documents one by one.
    await ix.upsert(posts(4001, 4400));
    const grown = await ix.search({ q: 'beta' });
    const grownTruth = await open(db, { window: 100_000 }).search({ q: 'beta' });
    expect(grownTruth.total).toBe(766);
    expect(Math.abs(grown.total - 766) / 766).toBeLessThan(0.02);
    // a window that reaches below the histogram's top mixes both parts
    const mixed = await ix.search({ q: 'gamma' });
    const mixedTruth = await open(db, { window: 100_000 }).search({ q: 'gamma' });
    expect(mixedTruth.total).toBe(153);
    expect(mixed.totalExact).toBe(false);
    expect(Math.abs(mixed.total - 153) / 153).toBeLessThan(0.05);
    // narrow queries stay exact
    const narrow = await ix.search({ q: 'post 4321' });
    expect(narrow.totalExact).toBe(true);
  });

  it('reads the histogram once per isolate and refresh, and only for a broad query', async () => {
    const db = new DatabaseSync(':memory:');
    const ix = open(db);
    await ix.upsert(posts(1, 600));
    await ix.refreshStats();
    const sqls: string[] = [];
    const driver = nodeDriver(db);
    const spy = open(db);
    (spy as unknown as { driver: unknown }).driver = {
      ...driver,
      batch: (s: { sql: string }[]) => (sqls.push(...s.map((x) => x.sql)), driver.batch(s as never)),
    };
    const reads = () => sqls.filter((s) => s.includes("key = 'density'")).length;
    await spy.search({ q: 'beta' });
    expect(reads()).toBe(1); // first search of this instance: asks (a CASE: a narrow query would read nothing)
    await spy.search({ q: 'beta' });
    await spy.search({ q: 'alpha' });
    expect(reads()).toBe(1); // cached
    await ix.refreshStats();
    await spy.search({ q: 'beta' }); // sees the new facets_at
    await spy.search({ q: 'beta' }); // re-reads
    await spy.search({ q: 'beta' });
    expect(reads()).toBe(2);
  });
});
