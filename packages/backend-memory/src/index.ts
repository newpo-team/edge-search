/**
 * `@edge-search/memory` — an in-memory search index with versioned gzip snapshots in R2.
 *
 * @packageDocumentation
 */
export { MemoryIndex, loadSnapshot, snapshotKey, suggest, type MemorySnapshot } from './memory.js';
export { openMemoryIndex, openMemoryIndex as openIndex, closeAll, type MemoryOpenOptions } from './open.js';
export { Engine, type SerializedEngine } from './engine.js';
