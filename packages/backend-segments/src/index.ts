/**
 * `@edge-search/segments` — immutable index segments in object storage (R2) for 100M+ documents, queried from
 * Cloudflare Workers with ranged reads and bounded memory per query.
 *
 * @packageDocumentation
 */
export { SegmentsIndex, type SegmentsIndexOptions } from './segments.js';
export { SegmentBuilder, type BuilderOptions, type SpillStore, type SpillRun } from './builder.js';
export { mergePlan, mergeSegments, type MergeOptions } from './merge.js';
export { commitManifest, loadManifest, type LoadedManifest, type Pointer } from './manifest.js';
export {
  countingStore,
  memoryStore,
  newStats,
  r2Store,
  type MemoryStoreOptions,
  type ObjectWriter,
  type R2Like,
  type R2StoreOptions,
  type SegmentStore,
  type StoredObjectInfo,
  type StoreStats,
} from './store.js';
export { PageReader, SharedPageCache, type CacheLike, type PageReaderOptions, type PageStats } from './pages.js';
export { deflateRaw, inflateRaw, type Compressor } from './deflate.js';
export { handleStoreRequest, type R2Multipart } from './http-store.js';
export {
  emptyManifest,
  FORMAT,
  manifestKey,
  pointerKey,
  segKey,
  segName,
  type Manifest,
  type RowField,
  type SegmentMeta,
} from './format.js';

// Format v2: immutable 1-2 file R2/CDN segments, zero-alloc kernel, zero-worker CDN client, rollups, and blob packs.
export * from './v2/index.js';
