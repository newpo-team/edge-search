/**
 * `@edge-search/memory` — an in-memory search index with versioned gzip snapshots in R2.
 *
 * @packageDocumentation
 */
export {
  MemoryIndex,
  loadIndex,
  loadSnapshot,
  snapshotKey,
  suggest,
  type MemorySnapshot,
  type SnapshotHeader,
} from './memory.js';
export { openMemoryIndex, openMemoryIndex as openIndex, closeAll, type MemoryOpenOptions } from './open.js';
export { Engine, type EngineParts, type SerializedEngine } from './engine.js';
