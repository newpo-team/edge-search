import { describe, expect, it } from 'vitest';
import type { BlobStore } from '@edge-search/core';
import { products, runContract, schema, type Product } from '@edge-search/core/testing';
import { closeAll, MemoryIndex, openMemoryIndex, snapshotKey } from '../src/index.js';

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
