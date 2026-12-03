import { describe, expect, it } from 'vitest';
import { gzip, type BlobStore } from '@edge-search/core';
import { products, runContract, schema, type Product } from '@edge-search/core/testing';
import { closeAll, Engine, loadIndex, MemoryIndex, openMemoryIndex, snapshotKey } from '../src/index.js';
import { multipartStore } from '../../core/testing/blobs.js';

runContract('memory', async (s, docs) => new MemoryIndex('test', s, '1', docs));

/** An R2 stand-in. */
export function fakeStore(): BlobStore & { keys: () => string[] } {
  const m = new Map<string, Uint8Array>();
  return {
    keys: () => [...m.keys()],
    async get(k) {
      const v = m.get(k);
      return v ? { arrayBuffer: async () => v.slice().buffer as ArrayBuffer } : null;
    },
    async put(k, v) {
      m.set(k, typeof v === 'string' ? new TextEncoder().encode(v) : new Uint8Array(v as Uint8Array));
    },
  };
}

const strip = (r: { took: number }) => ({ ...r, took: 0 });

describe('memory snapshot', () => {
  it('round-trips through JSON with identical results', async () => {
    const b = new MemoryIndex('t', schema, '1', products);
    const back = MemoryIndex.fromSnapshot(schema, JSON.parse(JSON.stringify(b.toSnapshot())));
    for (const q of ['avatar', 'synthsia', 'text video editor', 'desc', '', '视频'])
      expect(strip(await back.search({ q, facets: ['tags'], highlight: true }))).toEqual(
        strip(await b.search({ q, facets: ['tags'], highlight: true })),
      );
  });

  it('refuses a snapshot built with another schema', () => {
    const b = new MemoryIndex('t', schema, '1', products);
    const other = { ...schema, fields: { name: { weight: 1 } } };
    expect(() => MemoryIndex.fromSnapshot(other, b.toSnapshot())).toThrow(/different schema/);
  });
});

describe('openMemoryIndex (R2 snapshots)', () => {
  it('builds once, writes a versioned gzip snapshot, reuses it per isolate and reloads on a new version', async () => {
    closeAll();
    const store = fakeStore();
    let loads = 0;
    const load = async () => {
      loads++;
      return products;
    };
    const a = await openMemoryIndex<Product>({ version: 7, store, load }, 'dir:video', schema);
    expect(store.keys()).toEqual([snapshotKey('dir:video', '7')]);
    expect(await openMemoryIndex<Product>({ version: 7, store, load }, 'dir:video', schema)).toBe(a);
    closeAll(); // a fresh isolate: loads the snapshot, never calls load()
    const b = await openMemoryIndex<Product>({ version: 7, store, load }, 'dir:video', schema);
    expect(loads).toBe(1);
    expect(b).not.toBe(a);
    expect(strip(await b.search({ q: 'avatar', facets: ['tags'] }))).toEqual(
      strip(await a.search({ q: 'avatar', facets: ['tags'] })),
    );
    const c = await openMemoryIndex<Product>(
      { version: 8, store, load: async () => products.slice(0, 2) },
      'dir:video',
      schema,
    );
    expect(await c.count()).toBe(2);
    expect(c.version).toBe('8');
    expect(store.keys()).toHaveLength(2);
  });

  it('shares one load between concurrent first calls', async () => {
    closeAll();
    let loads = 0;
    const load = async () => {
      loads++;
      await new Promise((r) => setTimeout(r, 5));
      return products;
    };
    const [x, y] = await Promise.all([
      openMemoryIndex<Product>({ version: 1, load }, 'c', schema),
      openMemoryIndex<Product>({ version: 1, load }, 'c', schema),
    ]);
    expect(x).toBe(y);
    expect(loads).toBe(1);
  });

  it('rebuilds when the snapshot is corrupt', async () => {
    closeAll();
    const store = fakeStore();
    await store.put(snapshotKey('x', '1'), 'not gzip');
    const ix = await openMemoryIndex<Product>(
      { version: 1, store, load: async () => products, warn: () => {} },
      'x',
      schema,
    );
    expect(await ix.count()).toBe(6);
  });
});

describe('snapshot v3 (streamed gzipped NDJSON)', () => {
  const queries = ['avatar', 'synthsia', 'text video editor', 'desc', '', '视频'];
  const same = async (a: MemoryIndex<Product>, b: MemoryIndex<Product>) => {
    for (const q of queries)
      expect(
        strip(await b.search({ q, facets: ['tags'], highlight: true, sort: [{ field: 'rank', dir: 'desc' }] })),
      ).toEqual(
        strip(await a.search({ q, facets: ['tags'], highlight: true, sort: [{ field: 'rank', dir: 'desc' }] })),
      );
    for (const q of queries) expect(strip(await b.search({ q }))).toEqual(strip(await a.search({ q })));
  };

  it('writes header, one line per document, posting chunks and a trailer', () => {
    const a = new MemoryIndex('t', schema, '3', products);
    const lines = [...a.snapshotLines()].map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines[0]).toMatchObject({ v: 3, backend: 'memory', name: 't', version: '3', docs: products.length });
    expect(lines.slice(1, 1 + products.length).every((l) => 'd' in l && 's' in l && 'h' in l && 'n' in l)).toBe(true);
    expect(lines.at(-1)).toMatchObject({ end: true, docs: products.length });
    expect(lines.filter((l) => 'p' in l).length).toBe((lines.at(-1) as { chunks: number }).chunks);
  });

  it('round-trips through a store with identical results (streamed reader and multipart writer)', async () => {
    const t = multipartStore();
    const a = new MemoryIndex<Product>('dir/video', schema, '3', products, t.store);
    const key = await a.snapshot();
    expect(key).toBe(snapshotKey('dir/video', '3'));
    const b = (await loadIndex<Product>(t.store, 'dir/video', '3', schema))!;
    expect(b.version).toBe('3');
    await same(a, b);
    // later writes keep the insertion order / sequence of loaded documents
    await b.upsert([{ ...products[0]!, name: 'Renamed' }]);
    await a.upsert([{ ...products[0]!, name: 'Renamed' }]);
    await same(a, b);
    expect(await loadIndex(t.store, 'dir/video', '4', schema)).toBeNull();
  });

  it('still reads v2 snapshots', async () => {
    const store = fakeStore();
    const a = new MemoryIndex<Product>('t', schema, '2', products);
    await store.put(snapshotKey('t', '2'), await gzip(JSON.stringify(a.toSnapshot())));
    const b = (await loadIndex<Product>(store, 't', '2', schema))!;
    await same(a, b);
  });

  it('refuses unknown versions, other schemas and truncated or corrupt snapshots', async () => {
    const a = new MemoryIndex<Product>('t', schema, '1', products);
    const lines = [...a.snapshotLines()];
    const load = async (ls: string[], s = schema) => {
      const store = fakeStore();
      await store.put(snapshotKey('t', '1'), await gzip(ls.join('\n') + '\n'));
      return loadIndex<Product>(store, 't', '1', s);
    };
    await expect(load(lines)).resolves.toBeTruthy();
    await expect(load([JSON.stringify({ v: 4, backend: 'memory' })])).rejects.toThrow(
      /unknown memory snapshot format 4/,
    );
    await expect(load(lines, { ...schema, fields: { name: { weight: 1 } } })).rejects.toThrow(/different schema/);
    await expect(load(lines.slice(0, -1))).rejects.toThrow(/truncated/);
    await expect(load(lines.slice(0, 3).concat(lines.slice(-1)))).rejects.toThrow(/counts disagree/);
    await expect(load([lines[0]!, '{oops'])).rejects.toThrow(/line 2 is not JSON/);
  });

  it('openMemoryIndex rebuilds from the source on an unknown snapshot version', async () => {
    closeAll();
    const store = fakeStore();
    await store.put(snapshotKey('u', '1'), await gzip(JSON.stringify({ v: 99, backend: 'memory' }) + '\n'));
    let loads = 0;
    const warned: string[] = [];
    const ix = await openMemoryIndex<Product>(
      { version: 1, store, load: async () => (loads++, products), warn: (m, ...d) => warned.push(m + d.join(' ')) },
      'u',
      schema,
    );
    expect(loads).toBe(1);
    expect(await ix.count()).toBe(6);
    expect(warned.join()).toMatch(/unknown memory snapshot format 99/);
    // the rebuilt snapshot is v3 and loads in a fresh isolate
    closeAll();
    await openMemoryIndex<Product>({ version: 1, store, load: async () => (loads++, products) }, 'u', schema);
    expect(loads).toBe(1);
  });

  it('splits postings into bounded chunks covering every term once', () => {
    const a = new MemoryIndex<Product>('t', schema, '1', products);
    a.searchSync({ limit: 1 });
    const engine = (a as unknown as { engine: Engine }).engine;
    const chunks = [...engine.postingChunks(6)];
    expect(chunks.length).toBeGreaterThan(3);
    for (const c of chunks) {
      const n = c.terms.reduce((s, [, l]) => s + l.length, 0);
      expect(n <= 6 || c.terms.length === 1).toBe(true);
    }
    const whole = engine.toJSON().postings;
    const seen = new Map<string, number[]>();
    for (const c of chunks) for (const [t, l] of c.terms) seen.set(`${c.field}:${t}`, l);
    const expected = schema.fields ? Object.keys(schema.fields) : [];
    let total = 0;
    expected.forEach((f, fi) => {
      for (const [t, l] of Object.entries(whole[f] ?? {})) {
        total++;
        expect(seen.get(`${fi}:${t}`)).toEqual(l);
      }
    });
    expect(seen.size).toBe(total);
  });

  it('exports documents page by page', async () => {
    const a = new MemoryIndex<Product>('t', schema, '1', products);
    const pages: Product[][] = [];
    for await (const p of a.export(4)) pages.push(p);
    expect(pages.map((p) => p.length)).toEqual([4, 2]);
  });
});
