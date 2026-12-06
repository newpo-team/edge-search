/**
 * Offline segment builds in Node: stream documents into segments of at most `segmentDocs` documents each, spilling
 * postings to temporary files, compressing stored blocks with zlib.
 *
 * @module
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { resolveSchema, type Doc, type SearchSchema, type SortKey } from '@edge-search/core';
import { SegmentBuilder } from '../src/builder.js';
import type { SegmentMeta } from '../src/format.js';
import type { SegmentStore } from '../src/store.js';
import { appendDeltaV2, loadManifestV2 } from '../src/v2/builder.js';
import type { InlineManifestV2 } from '../src/v2/format.js';
import type { SegmentStoreV2 } from '../src/v2/store.js';
import { fileSpill } from './spill.js';

export interface BuildOptions {
  schema: SearchSchema;
  store: SegmentStore;
  /** Key prefix of the index (default: its name). */
  prefix: string;
  /** Documents per segment (default 5,000,000). */
  segmentDocs?: number;
  /** Stamp of the first document (default 0; `attach` shifts stamps after the index's newest anyway). */
  stampBase?: number;
  /** Directory for postings runs (default the OS temp dir). */
  spillDir?: string;
  /** Postings buffered before a spill (default 512 MiB). */
  spillBytes?: number;
  /** Called every 100,000 documents. */
  onProgress?: (docs: number, segments: number) => void;
}

/** Builds segments from a document stream; returns their metadata, oldest first (not yet attached). */
export async function buildSegments(docs: AsyncIterable<Doc> | Iterable<Doc>, o: BuildOptions): Promise<SegmentMeta[]> {
  const schema = resolveSchema(o.schema);
  const per = o.segmentDocs ?? 5_000_000;
  const tag = `b${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const spill = fileSpill(o.spillDir ?? join(tmpdir(), 'es-segments'));
  const metas: SegmentMeta[] = [];
  let stamp = o.stampBase ?? 0;
  let b: SegmentBuilder | null = null;
  let total = 0;
  const open = () =>
    new SegmentBuilder(schema, o.store, o.prefix, `${tag}-${String(metas.length).padStart(4, '0')}`, {
      stampBase: stamp,
      spill,
      spillBytes: o.spillBytes ?? 512 << 20,
      compress: (d) => deflateRawSync(d),
    });
  for await (const d of docs) {
    b ??= open();
    await b.add(d);
    total++;
    if (total % 100_000 === 0) o.onProgress?.(total, metas.length + 1);
    if (b.size >= per) {
      const m = await b.finish();
      metas.push(m);
      stamp = m.stampMax + 1;
      b = null;
    }
  }
  if (b && b.size) metas.push(await b.finish());
  return metas;
}

export interface BuildV2Options {
  schema: SearchSchema;
  store: SegmentStoreV2;
  /** Index name stored in the manifest. */
  name: string;
  /** Key prefix of the index (default: `name`). */
  prefix?: string;
  /** Documents per v2 segment batch (default 500,000). */
  segmentDocs?: number;
  /** Primary sort order for docID `0 .. N-1` (defaults to first sortable field DESC, else `[]`). */
  primarySort?: readonly SortKey[];
  /** Optional secondary sort orders to precompute as `ord.<key>` tables. */
  secondaryOrders?: readonly (readonly SortKey[])[];
  /** Force inline `.docs` inside `.eseg` (`true`) or standalone `.docs` (`false`). */
  inlineDocs?: boolean;
  /** Called after each flushed segment batch. */
  onProgress?: (docs: number, segments: number) => void;
}

/**
 * Streams documents from an iterable/async iterable into Format v2 segments using Node `zlib.deflateRawSync`,
 * atomically publishing each batch via `appendDeltaV2` (tombstoning replaced IDs in older segments).
 */
export async function buildSegmentsV2(
  docs: AsyncIterable<Doc> | Iterable<Doc>,
  o: BuildV2Options,
): Promise<InlineManifestV2> {
  const schema = resolveSchema(o.schema);
  const prefix = o.prefix ?? o.name;
  const per = Math.max(1, o.segmentDocs ?? 500_000);
  const compress = (d: Uint8Array) => deflateRawSync(d);

  let batch: Doc[] = [];
  let total = 0;
  let segmentsBuilt = 0;
  let lastManifest: InlineManifestV2 | null = null;

  const flush = async () => {
    if (batch.length === 0) return;
    const res = await appendDeltaV2({
      schema,
      store: o.store,
      prefix,
      name: o.name,
      upserts: batch,
      primarySort: o.primarySort,
      secondaryOrders: o.secondaryOrders,
      inlineDocs: o.inlineDocs,
      compress,
    });
    lastManifest = res.manifest;
    segmentsBuilt++;
    o.onProgress?.(total, segmentsBuilt);
    batch = [];
  };

  for await (const d of docs) {
    batch.push(d);
    total++;
    if (batch.length >= per) await flush();
  }
  await flush();

  if (lastManifest) return lastManifest;
  return (await loadManifestV2(o.store, prefix, o.name, schema.fingerprint)).manifest;
}
