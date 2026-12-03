/**
 * `@edge-search/sqlite` — SQLite FTS5 search backend for Cloudflare D1 and Durable Object SQLite.
 *
 * @packageDocumentation
 */
export {
  SqliteIndex,
  type ExportOptions,
  type SqliteIndexOptions,
  type SqliteStats,
  type StoredRow,
} from './sqlite.js';
export {
  d1Driver,
  durableObjectDriver,
  type D1Like,
  type DurableObjectStorageLike,
  type SqlDriver,
  type SqlResult,
  type SqlStatement,
} from './driver.js';
export { kwToken, layout, FORMAT, type Layout } from './layout.js';
export {
  moveChunk,
  moveCursor,
  pruneChunk,
  sampleCheck,
  type MoveChunkOptions,
  type MoveCursor,
  type MoveOp,
  type MovePair,
  type MoveTotals,
} from './move.js';
