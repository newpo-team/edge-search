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

  it('rankWindow ranks only the most recent documents; sortScanLimit falls back to a window sort', async () => {
    const ix = make(new DatabaseSync(':memory:'), { rankWindow: 2 });
    await ix.upsert(products);
    const r = await ix.search({ q: 'video' });
    expect(r.hits.map((h) => h.id).sort()).toEqual(['kling']);
    const small = make(new DatabaseSync(':memory:'), { window: 2, sortScanLimit: 2 });
    await small.upsert(products);
    const s = await small.search({ q: 'video', sort: [{ field: 'rank' }] });
    expect(s.meta?.sortExact).toBe(false);
    expect(s.hits.length).toBeGreaterThan(0);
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
    const windowed = make(new DatabaseSync(':memory:'), { rankWindow: 3 });
    await windowed.upsert(products);
    const w = await windowed.search({ q: 'video', boost: { recency } });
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
