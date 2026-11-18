/**
 * Driver for Node's built-in `node:sqlite` (Node ≥ 22.5) — for tests, local tools and building shards offline.
 * Kept in its own entry point (`@edge-search/sqlite/node`) so Worker bundles never import `node:sqlite`.
 *
 * @module
 */
import type { SqlDriver } from './driver.js';

/** The structural slice of `DatabaseSync` the driver uses. */
export interface NodeSqliteLike {
  prepare(sql: string): {
    all(...params: unknown[]): unknown[];
    run(...params: unknown[]): { changes: number | bigint };
    readonly?: boolean;
  };
  exec(sql: string): void;
}

/**
 * Driver for a `node:sqlite` `DatabaseSync`. Node doesn't report rows read; `rowsRead` is the number of rows
 * returned and `rowsWritten` the change count (an approximation of D1's billing counters, which also count index rows).
 */
export function nodeDriver(db: NodeSqliteLike): SqlDriver {
  const cache = new Map<string, ReturnType<NodeSqliteLike['prepare']>>();
  const stmt = (sql: string) => {
    let s = cache.get(sql);
    if (!s) {
      s = db.prepare(sql);
      cache.set(sql, s);
      if (cache.size > 200) cache.delete(cache.keys().next().value!);
    }
    return s;
  };
  return {
    kind: 'node',
    async batch(statements) {
      db.exec('BEGIN');
      try {
        const out = statements.map((s) => {
          const p = stmt(s.sql);
          const params = (s.params ?? []).map((v) => (typeof v === 'boolean' ? Number(v) : v));
          if (/^\s*(SELECT|WITH|PRAGMA)/i.test(s.sql) && !/^\s*WITH[\s\S]*\b(INSERT|UPDATE|DELETE)\b/i.test(s.sql)) {
            const rows = p.all(...params) as Record<string, unknown>[];
            return { rows, rowsRead: rows.length, rowsWritten: 0 };
          }
          if (/\bRETURNING\b/i.test(s.sql)) {
            const rows = p.all(...params) as Record<string, unknown>[];
            return { rows, rowsRead: 0, rowsWritten: rows.length };
          }
          const r = p.run(...params);
          return { rows: [], rowsRead: 0, rowsWritten: Number(r.changes) };
        });
        db.exec('COMMIT');
        return out;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
    async size() {
      const r = db
        .prepare('SELECT page_count * page_size AS n FROM pragma_page_count(), pragma_page_size()')
        .all() as Array<{ n: number }>;
      return r[0]?.n ?? null;
    },
  };
}
