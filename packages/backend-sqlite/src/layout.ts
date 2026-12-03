/**
 * Table layout and DDL of one index inside a SQLite database (D1 or a Durable Object). Several indexes can share a
 * database: every table is prefixed with the index name.
 *
 * - `<p>_docs`   — one row per document: internal integer `rid` (insertion order), external `id` (unique), the stored
 *                  JSON `body`, and one column per sortable field (`s_<hash>`), optionally B-tree indexed.
 * - `<p>_fts`    — contentless FTS5 table (`contentless_delete=1`): one column per text field holding the analyzer's
 *                  terms (space-joined), plus a `kw` column with hashed keyword tokens used for filters.
 * - `<p>_vocab`, `<p>_vcol` — fts5vocab views of the index (term → document count), for typo checks.
 * - `<p>_terms`  — typo-candidate vocabulary (term → document count), refreshed by `refreshTerms()`.
 * - `<p>_tkeys`  — symmetric-delete keys of those terms (SymSpell): a typo's candidates are the terms sharing a key
 *                  with it, wherever the typo is.
 * - `<p>_facets` — precomputed facet counts over the whole index, refreshed by `refreshStats()`.
 * - `<p>_meta`   — storage format, schema fingerprint, document count, data version.
 *
 * @module
 */
import { hash53, type ResolvedSchema } from '@edge-search/core';
import type { SqlStatement } from './driver.js';

/** Storage format version (bumped when the table layout changes; see MIGRATIONS in sqlite.ts). */
export const FORMAT = 3;

export interface Layout {
  meta: string;
  docs: string;
  fts: string;
  vocab: string;
  vcol: string;
  terms: string;
  tkeys: string;
  facets: string;
  /** FTS column per text field (t0 = head). */
  textCols: string[];
  /** sortable field → docs column */
  sortCols: Map<string, string>;
  /** sortable fields that get a B-tree index */
  indexed: Set<string>;
}

const NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,40}$/;

export function layout(name: string, s: ResolvedSchema, indexSortable: boolean | readonly string[]): Layout {
  if (!NAME_RE.test(name)) throw new Error(`index name must match ${String(NAME_RE)} (it prefixes table names)`);
  // Numeric columns: sortable fields plus the geo point (columns for range / distance conditions, not indexed).
  const geo = s.source.geo ? [s.source.geo.lat, s.source.geo.lng] : [];
  const sortCols = new Map(
    [...new Set([...s.sortable, ...geo])].map((f) => [f, `s_${hash53(f).toString(36)}`] as const),
  );
  const indexed = new Set(
    indexSortable === true
      ? [...s.sortable]
      : indexSortable === false
        ? []
        : indexSortable.filter((f) => s.sortable.has(f)),
  );
  return {
    meta: `${name}_meta`,
    docs: `${name}_docs`,
    fts: `${name}_fts`,
    vocab: `${name}_vocab`,
    vcol: `${name}_vcol`,
    terms: `${name}_terms`,
    tkeys: `${name}_tkeys`,
    facets: `${name}_facets`,
    textCols: s.textFields.map((_, i) => `t${i}`),
    sortCols,
    indexed,
  };
}

/** Keyword token for (field, value) in the `kw` column: alphanumeric so the FTS tokenizer keeps it whole. */
export const kwToken = (field: string, value: string): string =>
  `k${hash53(field).toString(36)}x${hash53(value).toString(36)}`;

/** Present in every document's `kw` column: the positive operand for exclusion-only queries. */
export const ALL_TOKEN = 'kall';

export interface DdlOptions {
  prefixIndex: readonly number[] | false;
}

/** Statements creating every table of the index (idempotent). */
export function createStatements(l: Layout, o: DdlOptions): SqlStatement[] {
  const sortDefs = [...l.sortCols.values()].map((c) => `, ${c}`).join('');
  const prefix = o.prefixIndex && o.prefixIndex.length ? `, prefix='${o.prefixIndex.join(' ')}'` : '';
  const out: SqlStatement[] = [
    { sql: `CREATE TABLE IF NOT EXISTS ${l.meta} (key TEXT PRIMARY KEY, value) WITHOUT ROWID` },
    {
      sql: `CREATE TABLE IF NOT EXISTS ${l.docs} (rid INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, body TEXT NOT NULL${sortDefs})`,
    },
    {
      sql:
        `CREATE VIRTUAL TABLE IF NOT EXISTS ${l.fts} USING fts5(${[...l.textCols, 'kw'].join(', ')}, ` +
        `content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 0'${prefix})`,
    },
    { sql: `CREATE VIRTUAL TABLE IF NOT EXISTS ${l.vocab} USING fts5vocab(${l.fts}, 'row')` },
    { sql: `CREATE VIRTUAL TABLE IF NOT EXISTS ${l.vcol} USING fts5vocab(${l.fts}, 'col')` },
    {
      sql: `CREATE TABLE IF NOT EXISTS ${l.terms} (lead TEXT NOT NULL, len INTEGER NOT NULL, term TEXT NOT NULL, df INTEGER NOT NULL, PRIMARY KEY (lead, len, term)) WITHOUT ROWID`,
    },
    termKeysTable(l),
    {
      sql: `CREATE TABLE IF NOT EXISTS ${l.facets} (field TEXT NOT NULL, value TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (field, value)) WITHOUT ROWID`,
    },
    // Deleting a document removes its index row in the same statement (immediately consistent).
    {
      sql: `CREATE TRIGGER IF NOT EXISTS ${l.docs}_ad AFTER DELETE ON ${l.docs} BEGIN DELETE FROM ${l.fts} WHERE rowid = old.rid; END`,
    },
  ];
  for (const f of l.indexed) out.push(indexStatement(l, f));
  return out;
}

/**
 * Symmetric-delete keys of the typo vocabulary: (key, deletions, term), one row per distinct key of a term. A lookup
 * reads the rows of the query's keys with at most the typo budget's deletions — a few B-tree ranges.
 */
export function termKeysTable(l: Layout): SqlStatement {
  return {
    sql: `CREATE TABLE IF NOT EXISTS ${l.tkeys} (key TEXT NOT NULL, d INTEGER NOT NULL, term TEXT NOT NULL, PRIMARY KEY (key, d, term)) WITHOUT ROWID`,
  };
}

export function indexStatement(l: Layout, field: string): SqlStatement {
  const c = l.sortCols.get(field)!;
  return { sql: `CREATE INDEX IF NOT EXISTS ${l.docs}_${c} ON ${l.docs} (${c})` };
}

/** JSON path of a top-level field, quoted. */
export const jsonPath = (field: string): string => `'$."${field.replace(/'/g, "''")}"'`;

/** FTS5 string literal for a term. */
export const ftsQuote = (t: string): string => `"${t.replace(/"/g, '""')}"`;
