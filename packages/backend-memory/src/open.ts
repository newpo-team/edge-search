/**
 * `openMemoryIndex`: one loaded index per name in this isolate. The first call loads the R2 snapshot (or builds from
 * `load()` and writes the snapshot); later calls with the same version return the same object; a new version loads
 * again and the old one is dropped. Concurrent first calls share one load.
 *
 * @module
 */
import type { BlobStore, Doc, SearchSchema } from '@edge-search/core';
import { loadSnapshot, MemoryIndex } from './memory.js';

export interface MemoryOpenOptions<D extends Doc> {
  /** The data version (e.g. a counter bumped on every write). A different version = a different snapshot. */
  version: string | number;
  /** Where snapshots live (an R2 bucket binding). Without it the index is built from `load()` in every isolate. */
  store?: BlobStore;
  /** Source of truth: every document, in the order empty-query results should come back. Called on a snapshot miss. */
  load: () => Promise<Iterable<D>>;
  /** Schedule the snapshot write without blocking the response (`ctx.waitUntil`). Default: awaited. */
  waitUntil?: (p: Promise<unknown>) => void;
  /** Logger for snapshot problems (default `console.warn`). */
  warn?: (message: string, ...details: unknown[]) => void;
}

const open = new Map<string, { version: string; index: Promise<MemoryIndex<Doc>> }>();

export async function openMemoryIndex<D extends Doc>(
  opts: MemoryOpenOptions<D>,
  name: string,
  schema: SearchSchema<D>,
): Promise<MemoryIndex<D>> {
  const version = String(opts.version);
  const warn = opts.warn ?? ((m: string, ...d: unknown[]) => console.warn(m, ...d));
  const hit = open.get(name);
  if (hit && hit.version === version) return (await hit.index) as unknown as MemoryIndex<D>;
  const p = (async () => {
    if (opts.store) {
      try {
        const snap = await loadSnapshot<D>(opts.store, name, version);
        if (snap) return MemoryIndex.fromSnapshot(schema, snap, opts.store);
      } catch (e) {
        warn('edge-search: snapshot unusable, rebuilding', name, version, String(e));
      }
    }
    const m = new MemoryIndex<D>(name, schema, version, await opts.load(), opts.store);
    m.searchSync({ limit: 1 }); // build now, not on the first query
    if (opts.store) {
      const w = m.snapshot().catch((e) => warn('edge-search: snapshot write failed', name, version, String(e)));
      if (opts.waitUntil) opts.waitUntil(w);
      else await w;
    }
    return m;
  })();
  open.set(name, { version, index: p as unknown as Promise<MemoryIndex<Doc>> });
  try {
    return await p;
  } catch (e) {
    if (open.get(name)?.index === (p as unknown)) open.delete(name);
    throw e;
  }
}

/** Forgets every loaded index in this isolate (tests, or to free memory). */
export function closeAll(): void {
  open.clear();
}
