/**
 * A tiny driver interface over the SQLite flavours edge-search runs on: Cloudflare D1, Durable Object SQLite storage
 * and (for tests and local tools) `node:sqlite`. All the backend needs is "run these statements in one round trip,
 * atomically, and tell me the rows and the rows read / written".
 *
 * @module
 */

export interface SqlStatement {
  sql: string;
  params?: readonly unknown[];
}

export interface SqlResult {
  rows: Record<string, unknown>[];
  /** Rows the statement read, as the platform bills them (D1 / DO); an estimate on node. */
  rowsRead: number;
  rowsWritten: number;
}

export interface SqlDriver {
  /** `'d1'`, `'durable-object'`, `'node'`, … — informational. */
  readonly kind: string;
  /** Runs the statements in order, in one transaction, in one round trip. */
  batch(statements: readonly SqlStatement[]): Promise<SqlResult[]>;
  /** Database size in bytes, when the platform exposes it. */
  size?(): Promise<number | null>;
}

// ---- Cloudflare D1 -------------------------------------------------------------------------------------------------

/** The structural slice of a D1 binding (`D1Database` or a `D1DatabaseSession`) the driver uses. */
export interface D1Like {
  prepare(sql: string): { bind(...values: unknown[]): unknown };
  batch(statements: unknown[]): Promise<
    Array<{
      results?: Record<string, unknown>[];
      meta?: { rows_read?: number; rows_written?: number; size_after?: number };
    }>
  >;
}

/**
 * Driver for a D1 binding. Pass `db.withSession()` instead of `db` to read from replicas with sequential
 * consistency. D1 limits each statement to 100 bound parameters and 100 KB of SQL; the backend binds documents as one
 * JSON parameter, so these limits don't constrain batch size (a bound string may be up to 2 MB).
 */
export function d1Driver(db: D1Like): SqlDriver {
  let lastSize: number | null = null;
  return {
    kind: 'd1',
    async batch(statements) {
      if (!statements.length) return [];
      const res = await db.batch(statements.map((s) => db.prepare(s.sql).bind(...(s.params ?? []))));
      return res.map((r) => {
        if (typeof r.meta?.size_after === 'number') lastSize = r.meta.size_after;
        return { rows: r.results ?? [], rowsRead: r.meta?.rows_read ?? 0, rowsWritten: r.meta?.rows_written ?? 0 };
      });
    },
    async size() {
      if (lastSize === null) await this.batch([{ sql: 'SELECT 1' }]);
      return lastSize;
    },
  };
}

// ---- Durable Object SQLite ------------------------------------------------------------------------------------------

/** The structural slice of `DurableObjectStorage` the driver uses. */
export interface DurableObjectStorageLike {
  sql: {
    exec(
      sql: string,
      ...bindings: unknown[]
    ): Iterable<Record<string, unknown>> & {
      toArray(): Record<string, unknown>[];
      rowsRead: number;
      rowsWritten: number;
    };
    readonly databaseSize: number;
  };
  transactionSync<T>(fn: () => T): T;
}

/** Driver for a SQLite-backed Durable Object's storage (`ctx.storage`). Statements run synchronously, in-process. */
export function durableObjectDriver(storage: DurableObjectStorageLike): SqlDriver {
  return {
    kind: 'durable-object',
    async batch(statements) {
      return storage.transactionSync(() =>
        statements.map((s) => {
          const c = storage.sql.exec(s.sql, ...(s.params ?? []));
          const rows = c.toArray();
          return { rows, rowsRead: c.rowsRead, rowsWritten: c.rowsWritten };
        }),
      );
    },
    async size() {
      return storage.sql.databaseSize;
    },
  };
}
