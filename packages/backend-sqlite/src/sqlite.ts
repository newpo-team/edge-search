/**
 * Backend `sqlite`: SQLite FTS5 on Cloudflare D1 or Durable Object SQLite (or node:sqlite).
 *
 * How a search runs (one round trip in the common case):
 * - **Relevance** comes from FTS5's own `ORDER BY rank` with per-field BM25 weights. D1 bills only the rows FTS5 hands
 *   back (≈ the page size), but FTS5 scores every match internally, so latency grows with the match count.
 * - **Counts and facets** come from a *window*: the `window` most recently inserted matches (default 1,000). When a
 *   query matches fewer, counts and facets are exact; otherwise `total` is extrapolated from the share of documents
 *   the window spans (a rowid → document-count histogram stored by `refreshStats()`) and facet counts are scaled from
 *   the window (`totalExact` / `facetsExact` = false). This bounds rows
 *   read per query at roughly `window × (1 + facets)` however broad the query is.
 * - **Sorting** by a field is exact: narrow queries sort the window; broad ones walk the field's B-tree index and probe
 *   FTS5 per row until the page is full.
 * - **Typos**: query terms missing from the index (fts5vocab lookup in the same round trip) are corrected against a
 *   vocabulary table with symmetric-delete keys (`refreshTerms()`), costing two extra round trips only for those
 *   queries.
 *
 * @module
 */
import {
  annotate,
  bestCorrection,
  deleteKeys,
  FIRST_LETTER_MIN_LENGTH,
  MAX_COLLAPSE_DEPTH,
  checkCollapse,
  checkFacets,
  disjunctiveFields,
  withoutField,
  checkSort,
  decodeCursor,
  DEFAULT_FACET_LIMIT,
  docId,
  encodeCursor,
  makeMatcher,
  boostMultiplier,
  checkNear,
  coverCells,
  DISTANCE,
  distance2Sql,
  distanceKm,
  geoCells,
  pointOf,
  resolveRanking,
  type NearFilter,
  type ResolvedRanking,
  normalize,
  surfaceForm,
  ms,
  normalizeFilters,
  now,
  paging,
  parseQuery,
  project,
  queryKey,
  resolveSchema,
  scaleFacets,
  SearchError,
  sortValue,
  storedPart,
  textOf,
  topValues,
  typoBudget,
  valuesOf,
  type Doc,
  type KeywordFilter,
  type NormalizedFilter,
  type ParsedQuery,
  type RangeFilter,
  type ResolvedSchema,
  type SearchHit,
  type SearchIndex,
  type SearchRequest,
  type SearchResponse,
  type SearchSchema,
  type SortKey,
  type WriteResult,
} from '@edge-search/core';
import type { SqlDriver, SqlResult, SqlStatement } from './driver.js';
import {
  ALL_TOKEN,
  createStatements,
  FORMAT,
  ftsQuote,
  indexStatement,
  jsonPath,
  termKeysTable,
  kwToken,
  layout,
  type Layout,
} from './layout.js';

export interface SqliteIndexOptions<D extends Doc = Doc> {
  driver: SqlDriver;
  /** Index name; prefixes every table (`[A-Za-z][A-Za-z0-9_]*`, ≤ 41 chars). */
  name: string;
  schema: SearchSchema<D>;
  /**
   * FTS5 prefix indexes (term lengths) for fast prefix queries. Default `[3]` (≈ +90% FTS index size; `[2, 3]` ≈ +170%);
   * `false` = none (prefix queries then scan the term range — slower for very short prefixes). See docs/scaling.md.
   */
  prefixIndex?: readonly number[] | false;
  /**
   * Create a B-tree index on sortable fields (true = all, or a list). Each index costs one extra row written per
   * document; without one, sorting a broad query by that field scans every match. Default true.
   */
  indexSortable?: boolean | readonly string[];
  /** Matches examined for counts / facets / sorted narrow queries (default 1,000). Rows read scale with it. */
  window?: number;
  /**
   * Broad queries (more matches than `window`) are relevance-ranked only among the `rankWindow` most recently inserted
   * documents. FTS5 scores every match of a query, so latency grows with the match count (≈ 2–2.5 µs per match); a
   * window bounds it for very large shards at the cost of not ranking older documents for those queries. Narrow
   * queries (at most `window` matches) are always ranked in full, and a broad query whose window can't fill the
   * requested page is re-ranked without it. The window boundary is a rowid stored by `refreshRankWindow()` (also run by
   * `refreshStats()`), so it counts documents even when deletes left gaps in the rowids; until the first refresh it is
   * estimated from the rowid density. Default: no window (exhaustive).
   */
  rankWindow?: number;
  /**
   * Shortest last word that is prefix-completed (default 3). Shorter prefixes match a huge share of the vocabulary
   * ("pr*" → product, principal, preferred, …) and make ranking expensive on large shards; they match exactly instead.
   */
  minPrefixLength?: number;
  /**
   * Broad sorted queries (more matches than `window`) are sorted exactly when the estimated match count is at most
   * this per shard (default 20,000; rows read ≈ 4 × matches). Above it, results are sorted within the window — the most
   * recently inserted matches — and `meta.sortExact` is false.
   */
  sortScanLimit?: number;
  /** Target size of one write statement's JSON payload in bytes (default 256 KiB; D1 allows 2 MB per value). */
  batchBytes?: number;
  /** Max documents per write statement (default 500). */
  batchDocs?: number;
  /** Write statements per round trip (default 4). */
  chunksPerTrip?: number;
  /**
   * On a schema change that needs a reindex (text fields, filterable fields or text options changed): `'throw'`
   * (default) or `'reindex'` (re-tokenize every stored document while opening — rows written ≈ 2 × documents).
   */
  onSchemaChange?: 'throw' | 'reindex';
  /**
   * Correct typos in the first letter of a word (≥ 5 letters); a same-first-letter correction wins ties on edits.
   * Default true.
   */
  firstLetterTypos?: boolean;
}

/** What `stats()` reports. */
/** A stored document as the sqlite backend keeps it: rowid (insertion order), id and the stored JSON body text. */
export interface StoredRow {
  rid: number;
  id: string;
  body: string;
}

export interface ExportOptions {
  /** Resume behind this rowid (default 0: from the start). */
  after?: number;
  /** Rows per round trip (default 1,000). */
  pageSize?: number;
}

export interface SqliteStats {
  docs: number;
  version: number;
  bytes: number | null;
  terms: number;
  facetsAt: string | null;
  termsAt: string | null;
}

/** Resume point: rowid, rank or sort values, and `o: 1` when the results are the partial-match (OR) fallback. */
type CursorState = {
  r: number;
  s?: number;
  v?: Array<number | string | null>;
  o?: 1;
  /** Boosted queries: the pinned time recency was computed at, and the re-scoring window size. */
  t?: number;
  d?: number;
  /** Collapse: groups returned so far (`r` is the rowid of the last group's best hit). */
  g?: number;
};

interface Expansion {
  /** include term index → alternatives (terms; prefix terms end with '*'). */
  alts: string[][];
  corrections: Map<string, string>;
  matchTerms: Set<string>;
  prefixes: string[];
}

const MIGRATIONS: Record<number, (l: Layout) => SqlStatement[]> = {
  // 1: initial layout (created by createStatements).
  // 2: (unreleased) a second-letter key on the typo vocabulary; superseded by 3 (nothing to do on the way to it).
  // 3: symmetric-delete keys for the typo vocabulary. The vocabulary is emptied so the next refreshTerms() rebuilds it
  //    with keys; until then corrections scan the live vocabulary, as for an index never refreshed.
  3: (l) => [
    { sql: `DROP INDEX IF EXISTS ${l.terms}_lead2` },
    termKeysTable(l),
    { sql: `DELETE FROM ${l.terms}` },
    { sql: `DELETE FROM ${l.meta} WHERE key = 'terms_at'` },
  ],
};

export class SqliteIndex<D extends Doc = Doc> implements SearchIndex<D> {
  readonly backend = 'sqlite' as const;
  readonly name: string;
  readonly schema: SearchSchema<D>;
  readonly resolved: ResolvedSchema<D>;
  readonly layout: Layout;
  version = '0';
  private readonly driver: SqlDriver;
  private readonly opts: Required<Omit<SqliteIndexOptions<D>, 'driver' | 'name' | 'schema'>>;
  private readyP: Promise<void> | null = null;
  /** Precomputed facet counts exist (learned from a previous response's meta). */
  private statsKnown = false;
  /** Document count seen by the last search. */
  private lastDocs = 0;
  /** `facets_at` seen by the last search (undefined: no search yet). */
  private lastStatsAt: string | null | undefined = undefined;
  /** The rowid density histogram (`refreshStats()`), cached per isolate with the `facets_at` it was read under. */
  private density: { at: string | null; value: Density | null } | null = null;
  private keywordFields: string[];

  constructor(o: SqliteIndexOptions<D>) {
    this.driver = o.driver;
    this.name = o.name;
    this.schema = o.schema;
    this.resolved = resolveSchema(o.schema);
    this.opts = {
      prefixIndex: o.prefixIndex ?? [3],
      indexSortable: o.indexSortable ?? true,
      window: Math.max(1, Math.floor(o.window ?? 1000)),
      sortScanLimit: Math.max(0, Math.floor(o.sortScanLimit ?? 20_000)),
      rankWindow: Math.max(0, Math.floor(o.rankWindow ?? 0)),
      minPrefixLength: Math.max(1, Math.floor(o.minPrefixLength ?? 3)),
      batchBytes: Math.min(1_800_000, o.batchBytes ?? 256 * 1024),
      batchDocs: Math.max(1, o.batchDocs ?? 500),
      chunksPerTrip: Math.max(1, o.chunksPerTrip ?? 4),
      onSchemaChange: o.onSchemaChange ?? 'throw',
      firstLetterTypos: o.firstLetterTypos ?? true,
    };
    this.layout = layout(o.name, this.resolved, this.opts.indexSortable);
    this.keywordFields = [...this.resolved.filterable];
  }

  /** Creates or migrates the tables (idempotent; every method calls it once). */
  ready(): Promise<void> {
    if (!this.readyP) this.readyP = this.init().catch((e) => ((this.readyP = null), Promise.reject(e)));
    return this.readyP;
  }

  // ---------------------------------------------------------------------------------------------------- schema ----

  /**
   * One statement on an existing index whose schema and indexes are unchanged (the common cold start): reads the
   * format, fingerprint and the list of sort indexes already created. Creates the tables when they don't exist,
   * migrates on a schema change, and creates sort indexes only when the stored list differs.
   */
  private async init(): Promise<void> {
    const l = this.layout;
    let meta: Map<string, unknown>;
    try {
      const [r] = await this.driver.batch([
        { sql: `SELECT key, value FROM ${l.meta} WHERE key IN ('format', 'fingerprint', 'schema', 'indexes')` },
      ]);
      meta = new Map(r!.rows.map((x) => [String(x.key), x.value]));
    } catch (e) {
      if (!/no such table/i.test(String((e as Error)?.message ?? e))) throw e;
      meta = new Map();
    }
    if (!meta.has('fingerprint')) {
      await this.driver.batch([
        ...createStatements(l, this.opts),
        {
          sql: `INSERT OR IGNORE INTO ${l.meta} (key, value) VALUES ('format', ?), ('fingerprint', ?), ('schema', ?), ('docs', 0), ('version', 0)`,
          params: [FORMAT, this.resolved.fingerprint, JSON.stringify(this.describe())],
        },
        this.indexesStatement(),
      ]);
      return;
    }
    let format = Number(meta.get('format') ?? 1);
    if (format > FORMAT)
      throw new SearchError('schema_mismatch', `index ${this.name} uses storage format ${format}; upgrade edge-search`);
    while (format < FORMAT) {
      const step = MIGRATIONS[format + 1];
      if (step) await this.driver.batch(step(l));
      format++;
      await this.driver.batch([{ sql: `UPDATE ${l.meta} SET value = ? WHERE key = 'format'`, params: [format] }]);
    }
    if (meta.get('fingerprint') !== this.resolved.fingerprint) await this.migrateSchema(meta);
    else {
      const have = parseList(meta.get('indexes'));
      // Indexes requested after creation (or created before the list was recorded): cheap, idempotent.
      if ([...l.indexed].some((f) => !have.includes(f)))
        await this.driver.batch([...[...l.indexed].map((f) => indexStatement(l, f)), this.indexesStatement(have)]);
    }
  }

  /** Records the sort indexes that exist (`_meta.indexes`): those created by this object plus `have`. */
  private indexesStatement(have: string[] = []): SqlStatement {
    return {
      sql: `INSERT OR REPLACE INTO ${this.layout.meta} (key, value) VALUES ('indexes', ?)`,
      params: [JSON.stringify([...new Set([...have, ...this.layout.indexed])].sort())],
    };
  }

  private describe() {
    const s = this.resolved;
    return {
      fields: s.textFields,
      filterable: [...s.filterable].sort(),
      sortable: [...s.sortable].sort(),
      geo: s.source.geo ?? null,
      text: s.analyzer.options,
    };
  }

  /** Applies a schema change: cheap changes in place, others need a reindex. */
  private async migrateSchema(meta: Map<string, unknown>): Promise<void> {
    const l = this.layout;
    const before = JSON.parse(String(meta.get('schema') ?? '{}')) as ReturnType<SqliteIndex['describe']>;
    const now_ = this.describe();
    const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
    const needsReindex =
      !same(before.fields, now_.fields) ||
      !same(before.filterable, now_.filterable) ||
      !same(before.geo ?? null, now_.geo) ||
      !same({ ...before.text, synonyms: undefined }, { ...now_.text, synonyms: undefined });
    // New sortable fields: add the column and backfill it from the stored body (rows written ≈ documents).
    const stmts: SqlStatement[] = [];
    const cols = (
      await this.driver.batch([{ sql: `SELECT name FROM pragma_table_info(?)`, params: [l.docs] }])
    )[0]!.rows.map((r) => String(r.name));
    for (const [field, col] of l.sortCols) {
      if (cols.includes(col)) continue;
      stmts.push({ sql: `ALTER TABLE ${l.docs} ADD COLUMN ${col}` });
      stmts.push({ sql: `UPDATE ${l.docs} SET ${col} = body ->> ${jsonPath(field)}` });
    }
    for (const f of l.indexed) stmts.push(indexStatement(l, f));
    stmts.push(this.indexesStatement());
    await this.driver.batch(stmts);
    if (needsReindex) {
      if (this.opts.onSchemaChange !== 'reindex')
        throw new SearchError(
          'schema_mismatch',
          `index ${this.name}: text fields, filterable fields or text options changed; reopen with onSchemaChange: 'reindex' (re-tokenizes every document)`,
        );
      await this.reindexAll();
    }
    await this.driver.batch([
      { sql: `UPDATE ${l.meta} SET value = ? WHERE key = 'fingerprint'`, params: [this.resolved.fingerprint] },
      { sql: `INSERT OR REPLACE INTO ${l.meta} (key, value) VALUES ('schema', ?)`, params: [JSON.stringify(now_)] },
    ]);
  }

  /** Rebuilds the FTS index from stored bodies, in pages (needs the text fields to be stored). */
  async reindex(): Promise<{ docs: number }> {
    await this.ready();
    return this.reindexAll();
  }

  private async reindexAll(): Promise<{ docs: number }> {
    const l = this.layout;
    const s = this.resolved;
    if (s.stored && !s.textFields.every((f) => s.stored!.includes(f)))
      throw new SearchError('schema_mismatch', 'reindex needs every text field in schema.stored');
    let after = 0;
    let n = 0;
    const cols = [...l.textCols, 'kw'];
    for (;;) {
      const [page] = await this.driver.batch([
        { sql: `SELECT rid, body FROM ${l.docs} WHERE rid > ? ORDER BY rid LIMIT 500`, params: [after] },
      ]);
      const rows = page!.rows;
      if (!rows.length) break;
      const payload = rows.map((r) => {
        const d = JSON.parse(String(r.body)) as Doc;
        const t = this.tokens(d);
        return { r: Number(r.rid), t: t.text, k: t.kw };
      });
      await this.driver.batch([
        {
          sql: `INSERT OR REPLACE INTO ${l.fts} (rowid, ${cols.join(', ')}) SELECT j.value ->> 'r', ${l.textCols.map((_, i) => `j.value -> 't' ->> ${i}`).join(', ')}, j.value ->> 'k' FROM json_each(?) j`,
          params: [JSON.stringify(payload)],
        },
      ]);
      after = Number(rows.at(-1)!.rid);
      n += rows.length;
    }
    return { docs: n };
  }

  private async meta(): Promise<Map<string, unknown>> {
    const [r] = await this.driver.batch([{ sql: `SELECT key, value FROM ${this.layout.meta}` }]);
    return new Map(r!.rows.map((x) => [String(x.key), x.value]));
  }

  // ---------------------------------------------------------------------------------------------------- writes ----

  private tokens(d: Doc): { text: string[]; kw: string } {
    const s = this.resolved;
    const text = s.textFields.map((f) => s.analyzer.terms(textOf(d[f])).join(' '));
    const kw = [ALL_TOKEN];
    for (const f of this.keywordFields) for (const v of new Set(valuesOf(d[f]))) kw.push(kwToken(f, v));
    const pt = pointOf(s, d);
    if (pt) for (const c of geoCells(pt[0], pt[1])) kw.push(kwToken(GEO_FIELD, c));
    return { text, kw: kw.join(' ') };
  }

  private body(d: D): Doc {
    const s = this.resolved;
    const b = storedPart(s, d) as Doc;
    if (s.stored) for (const f of s.facets) if (f in d && !(f in b)) b[f] = d[f];
    return b;
  }

  async upsert(docs: Iterable<D>): Promise<WriteResult> {
    await this.ready();
    const l = this.layout;
    const sortFields = [...l.sortCols.keys()];
    // Last write wins within one call.
    const byId = new Map<string, D>();
    for (const d of docs) byId.set(docId(this.resolved, d), d);
    const sortSet = sortFields.map((f) => l.sortCols.get(f)!);
    const insertDocs =
      `INSERT INTO ${l.docs} (id, body${sortSet.map((c) => `, ${c}`).join('')}) ` +
      `SELECT j.value ->> 'i', j.value -> 'b'${sortSet.map((_, i) => `, j.value -> 's' ->> ${i}`).join('')} FROM json_each(?) j WHERE true ` +
      `ON CONFLICT(id) DO UPDATE SET body = excluded.body${sortSet.map((c) => `, ${c} = excluded.${c}`).join('')}`;
    const insertFts =
      `INSERT OR REPLACE INTO ${l.fts} (rowid, ${[...l.textCols, 'kw'].join(', ')}) ` +
      `SELECT d.rid, ${l.textCols.map((_, i) => `j.value -> 't' ->> ${i}`).join(', ')}, j.value ->> 'k' ` +
      `FROM json_each(?) j JOIN ${l.docs} d ON d.id = (j.value ->> 'i')`;
    const countNew = `UPDATE ${l.meta} SET value = value + (SELECT count(*) FROM json_each(?) j WHERE NOT EXISTS (SELECT 1 FROM ${l.docs} d WHERE d.id = j.value)) WHERE key = 'docs'`;
    let rowsWritten = 0;
    let rowsRead = 0;
    // Serialize and send one round trip (chunksPerTrip chunks) at a time, so only one trip's JSON exists at once.
    // (Trips were never one transaction together: a call that fails midway keeps the trips already sent.)
    let trip: SqlStatement[] = [];
    let chunks = 0;
    const send = async () => {
      if (!trip.length) return;
      trip.push({ sql: `UPDATE ${l.meta} SET value = value + 1 WHERE key = 'version'` });
      const res = await this.driver.batch(trip);
      trip = [];
      chunks = 0;
      for (const r of res) {
        rowsWritten += r.rowsWritten;
        rowsRead += r.rowsRead;
      }
    };
    let ids: string[] = [];
    let a: string[] = [];
    let b: string[] = [];
    let bytes = 0;
    const flush = async () => {
      if (!ids.length) return;
      trip.push(
        { sql: countNew, params: [JSON.stringify(ids)] },
        { sql: insertDocs, params: [`[${a.join(',')}]`] },
        { sql: insertFts, params: [`[${b.join(',')}]`] },
      );
      ids = [];
      a = [];
      b = [];
      bytes = 0;
      if (++chunks >= this.opts.chunksPerTrip) await send();
    };
    for (const [id, d] of byId) {
      const t = this.tokens(d);
      const ja = JSON.stringify({ i: id, b: this.body(d), s: sortFields.map((f) => sortValue(d[f])) });
      const jb = JSON.stringify({ i: id, t: t.text, k: t.kw });
      const size = ja.length + jb.length;
      if (size > this.opts.batchBytes * 4)
        throw new SearchError('too_large', `document ${id} is too large to index (${size} bytes)`);
      if (ids.length && (bytes + size > this.opts.batchBytes || ids.length >= this.opts.batchDocs)) await flush();
      ids.push(id);
      a.push(ja);
      b.push(jb);
      bytes += size;
    }
    await flush();
    await send();
    return { count: byId.size, rowsWritten, rowsRead };
  }

  async remove(ids: Iterable<string>): Promise<WriteResult> {
    await this.ready();
    const l = this.layout;
    const all = [...new Set([...ids].map(String))];
    let count = 0;
    let rowsWritten = 0;
    let rowsRead = 0;
    for (let i = 0; i < all.length; i += 1000) {
      const p = JSON.stringify(all.slice(i, i + 1000));
      const res = await this.driver.batch([
        { sql: `SELECT count(*) AS n FROM ${l.docs} WHERE id IN (SELECT value FROM json_each(?))`, params: [p] },
        {
          sql: `UPDATE ${l.meta} SET value = value - (SELECT count(*) FROM ${l.docs} WHERE id IN (SELECT value FROM json_each(?))) WHERE key = 'docs'`,
          params: [p],
        },
        { sql: `DELETE FROM ${l.docs} WHERE id IN (SELECT value FROM json_each(?))`, params: [p] },
        { sql: `UPDATE ${l.meta} SET value = value + 1 WHERE key = 'version'` },
      ]);
      count += Number(res[0]!.rows[0]?.n ?? 0);
      for (const r of res) {
        rowsWritten += r.rowsWritten;
        rowsRead += r.rowsRead;
      }
    }
    return { count, rowsWritten, rowsRead };
  }

  async get(ids: readonly string[]): Promise<D[]> {
    await this.ready();
    if (!ids.length) return [];
    const [r] = await this.driver.batch([
      {
        sql: `SELECT j.value AS id, d.body FROM json_each(?) j JOIN ${this.layout.docs} d ON d.id = j.value ORDER BY j.key`,
        params: [JSON.stringify(ids.map(String))],
      },
    ]);
    return r!.rows.map((x) => storedPart(this.resolved, JSON.parse(String(x.body)) as D));
  }

  async count(): Promise<number> {
    await this.ready();
    return Number((await this.meta()).get('docs') ?? 0);
  }

  async stats(): Promise<SqliteStats> {
    await this.ready();
    const l = this.layout;
    const [m, t] = await this.driver.batch([
      { sql: `SELECT key, value FROM ${l.meta}` },
      { sql: `SELECT count(*) AS n FROM ${l.terms}` },
    ]);
    const meta = new Map(m!.rows.map((x) => [String(x.key), x.value]));
    return {
      docs: Number(meta.get('docs') ?? 0),
      version: Number(meta.get('version') ?? 0),
      bytes: (await this.driver.size?.()) ?? null,
      terms: Number(t!.rows[0]?.n ?? 0),
      facetsAt: (meta.get('facets_at') as string | undefined) ?? null,
      termsAt: (meta.get('terms_at') as string | undefined) ?? null,
    };
  }

  /**
   * Recomputes whole-index facet counts (used for facets of an empty, unfiltered query on indexes larger than the
   * window), the rowid → document-count histogram that extrapolated totals use (deletes leave gaps in the rowids), and
   * the `rankWindow` boundary (`refreshRankWindow()`). Reads every document once (all facet fields and the histogram
   * in one pass), in rowid ranges of `chunk` rows per statement (each statement stays well under D1's 30 s limit) — run it
   * from a cron, not per request.
   */
  async refreshStats(chunk = 200_000): Promise<{ rowsRead: number; rowsWritten: number }> {
    await this.ready();
    const l = this.layout;
    // two scalar subqueries: SQLite answers a lone min() / max() from the rowid b-tree, but `min(rid), max(rid)` in one
    // SELECT scans every document
    const [range] = await this.driver.batch([
      { sql: `SELECT (SELECT min(rid) FROM ${l.docs}) AS lo, (SELECT max(rid) FROM ${l.docs}) AS hi` },
    ]);
    const lo = Number(range!.rows[0]?.lo ?? 0);
    const hi = Number(range!.rows[0]?.hi ?? 0);
    const counts = new Map<string, Map<string, number>>();
    const total = { rowsRead: range!.rowsRead, rowsWritten: 0 };
    const fields = [...this.resolved.facets];
    // Documents per rowid bucket (the density histogram behind extrapolated totals), counted in the same pass.
    const step = Math.max(1, Math.ceil((hi - lo + 1) / DENSITY_BUCKETS));
    const buckets = new Map<number, number>();
    if (hi > 0) {
      // One statement per chunk reads each document once for all facet fields and the histogram.
      const fs = facetSql(fields, `${l.docs} d WHERE d.rid > ? AND d.rid <= ?`);
      const terms = [
        ...fields.map((_, i) => fs.group(i)),
        `SELECT 'b' AS k, fv.rid / ${step} AS v, count(*) AS n FROM fv GROUP BY 2`,
      ];
      // D1 caps a compound SELECT at 5 terms (SQLITE_MAX_COMPOUND_SELECT): UNION at most COMPOUND_MAX per statement
      const sqls: string[] = [];
      for (let g = 0; g < terms.length; g += COMPOUND_MAX)
        sqls.push(`WITH ${fs.cte} ${terms.slice(g, g + COMPOUND_MAX).join(' UNION ALL ')}`);
      for (let from = lo - 1; from < hi; from += chunk) {
        // one call per statement: a batch is one transaction, and D1 meters a 10 s window per database
        // folded into the totals one result at a time (no copy of every chunk's rows)
        for (const sql of sqls)
          for (const r of await this.driver.batch([{ sql, params: [from, from + chunk] }])) {
            total.rowsRead += r.rowsRead;
            for (const row of r.rows) {
              if (row.k === 'b') {
                buckets.set(Number(row.v), (buckets.get(Number(row.v)) ?? 0) + Number(row.n));
                continue;
              }
              const f = fields[Number(String(row.k).slice(1))]!;
              let m = counts.get(f);
              if (!m) counts.set(f, (m = new Map()));
              m.set(String(row.v), (m.get(String(row.v)) ?? 0) + Number(row.n));
            }
          }
      }
    }
    // Memory: the totals are one entry per distinct facet value (inherent to exact whole-index counts); the replace
    // below is one atomic batch, so its 5,000-row parameters exist together, but no flattened copy of the totals does.
    const writes: SqlStatement[] = [{ sql: `DELETE FROM ${l.facets}` }];
    let rows: Array<[string, string, number]> = [];
    const insert = () => {
      if (!rows.length) return;
      writes.push({
        sql: `INSERT INTO ${l.facets} (field, value, n) SELECT j.value ->> 0, j.value ->> 1, j.value ->> 2 FROM json_each(?) j`,
        params: [JSON.stringify(rows)],
      });
      rows = [];
    };
    for (const [f, m] of counts) {
      for (const [v, n] of m) if (rows.push([f, v, n]) >= 5000) insert();
      counts.delete(f); // each field's map is garbage once serialized
    }
    insert();
    const at = new Date().toISOString();
    const b = [...buckets].sort((x, y) => x[0] - y[0]);
    const density: DensityJson = { at, lo, hi, step, docs: b.reduce((n, x) => n + x[1], 0), b };
    writes.push(
      { sql: `INSERT OR REPLACE INTO ${l.meta} (key, value) VALUES ('density', ?)`, params: [JSON.stringify(density)] },
      { sql: `INSERT OR REPLACE INTO ${l.meta} (key, value) VALUES ('facets_at', ?)`, params: [at] },
    );
    const w = sumRows(await this.driver.batch(writes));
    // The rank window boundary drifts with inserts and deletes like the counts do: refresh it on the same schedule.
    const rf = await this.refreshRankWindow();
    return { rowsRead: total.rowsRead + w.rowsRead + rf.rowsRead, rowsWritten: w.rowsWritten + rf.rowsWritten };
  }

  /**
   * Stores the `rankWindow` boundary: the rowid of the `rankWindow`-th most recent document (reads ≈ `rankWindow` rows
   * of the FTS index's doclist for one always-present token — run it from a cron, not per request). Documents inserted
   * later are always inside the window; until the next refresh, deletes among the newest documents shrink it.
   * `refreshStats()` calls it too. No-op without `rankWindow`.
   */
  async refreshRankWindow(): Promise<{ floor: number; rowsRead: number; rowsWritten: number }> {
    await this.ready();
    const n = this.opts.rankWindow;
    if (!(n > 0)) return { floor: 0, rowsRead: 0, rowsWritten: 0 };
    const l = this.layout;
    const res = await this.driver.batch([
      {
        sql:
          `INSERT OR REPLACE INTO ${l.meta} (key, value) SELECT ?, coalesce((SELECT rowid - 1 FROM ${l.fts} ` +
          `WHERE ${l.fts} MATCH ? ORDER BY rowid DESC LIMIT 1 OFFSET ?), 0)`,
        params: [rankFloorKey(n), `kw : ${ALL_TOKEN}`, n - 1],
      },
      { sql: `SELECT value FROM ${l.meta} WHERE key = ?`, params: [rankFloorKey(n)] },
    ]);
    return { floor: Number(res[1]!.rows[0]?.value ?? 0), ...sumRows(res) };
  }

  /**
   * Updates the typo-candidate vocabulary from the index (terms of ≥ 4 letters in ≥ `minDocs` documents, text columns
   * only) and its symmetric-delete keys, incrementally: terms that appeared get their row and keys (≈ 25 rows for a
   * word of ≥ 7 letters, 5–16 for shorter ones), terms that went away lose them, and document counts that moved by
   * more than 25% are updated in place; unchanged terms write nothing. Resumable: terms already keyed are skipped.
   * Reads the index vocabulary (one row per distinct term and column) a few times per call.
   */
  async refreshTerms(
    minDocs = 2,
  ): Promise<{ terms: number; added: number; removed: number; rowsRead: number; rowsWritten: number }> {
    await this.ready();
    const l = this.layout;
    // One leading-character range at a time instead of one statement over the whole vocabulary: no single call holds
    // the database for long (a D1 database serves one query at a time; multi-second statements starve everything
    // else). Each write chunk changes terms and their keys in one transaction, so they never disagree.
    const total = { rowsRead: 0, rowsWritten: 0 };
    let added = 0;
    let removed = 0;
    const add = (r: { rowsRead: number; rowsWritten: number }) => {
      total.rowsRead += r.rowsRead;
      total.rowsWritten += r.rowsWritten;
    };
    for (const [lo, hi] of TERM_RANGES) {
      const where = hi === null ? 'term >= ?' : 'term >= ? AND term < ?';
      const leadWhere = hi === null ? 'lead >= ?' : 'lead >= ? AND lead < ?';
      const bounds = hi === null ? [lo] : [lo, hi];
      const kept =
        `SELECT term, max(doc) AS df FROM ${l.vcol} WHERE ${where} AND col != 'kw' AND length(term) >= 4 ` +
        `GROUP BY term HAVING max(doc) >= ?`;
      const diff = await this.driver.batch([
        {
          sql: `SELECT v.term, v.df FROM (${kept}) v WHERE NOT EXISTS (SELECT 1 FROM ${l.terms} t WHERE t.lead = substr(v.term, 1, 1) AND t.len = length(v.term) AND t.term = v.term)`,
          params: [...bounds, minDocs],
        },
        {
          sql: `SELECT term FROM ${l.terms} WHERE ${leadWhere} AND term NOT IN (SELECT term FROM (${kept}))`,
          params: [...bounds, ...bounds, minDocs],
        },
      ]);
      add(sumRows(diff));
      const fresh = diff[0]!.rows.map((r) => ({ term: String(r.term), df: Number(r.df) }));
      const gone = diff[1]!.rows.map((r) => String(r.term));
      added += fresh.length;
      removed += gone.length;
      for (let i = 0; i < gone.length; i += TERMS_PER_CHUNK) {
        const part = gone.slice(i, i + TERMS_PER_CHUNK);
        add(
          sumRows(
            await this.driver.batch([
              {
                sql: `DELETE FROM ${l.tkeys} WHERE (key, d, term) IN (SELECT value ->> 0, value ->> 1, value ->> 2 FROM json_each(?))`,
                params: [JSON.stringify(part.flatMap(termKeyRows))],
              },
              {
                sql: `DELETE FROM ${l.terms} WHERE (lead, len, term) IN (SELECT substr(value, 1, 1), length(value), value FROM json_each(?))`,
                params: [JSON.stringify(part)],
              },
            ]),
          ),
        );
      }
      for (let i = 0; i < fresh.length; i += TERMS_PER_CHUNK) {
        const part = fresh.slice(i, i + TERMS_PER_CHUNK);
        add(
          sumRows(
            await this.driver.batch([
              {
                sql: `INSERT OR IGNORE INTO ${l.tkeys} (key, d, term) SELECT value ->> 0, value ->> 1, value ->> 2 FROM json_each(?)`,
                params: [JSON.stringify(part.flatMap((t) => termKeyRows(t.term)))],
              },
              {
                sql: `INSERT OR IGNORE INTO ${l.terms} (lead, len, term, df) SELECT substr(value ->> 0, 1, 1), length(value ->> 0), value ->> 0, value ->> 1 FROM json_each(?)`,
                params: [JSON.stringify(part.map((t) => [t.term, t.df]))],
              },
            ]),
          ),
        );
      }
      // Document counts only break ties between equally close corrections: a row is rewritten only when its count
      // moved by more than 25%, so a growing index does not rewrite every frequent term on every refresh.
      add(
        sumRows(
          await this.driver.batch([
            {
              sql:
                `UPDATE ${l.terms} SET df = v.df FROM (${kept}) v WHERE ${l.terms}.lead = substr(v.term, 1, 1) AND ${l.terms}.len = length(v.term) ` +
                `AND ${l.terms}.term = v.term AND (v.df * 4 < ${l.terms}.df * 3 OR v.df * 4 > ${l.terms}.df * 5)`,
              params: [...bounds, minDocs],
            },
          ]),
        ),
      );
    }
    const res = await this.driver.batch([
      { sql: `SELECT count(*) AS n FROM ${l.terms}` },
      {
        sql: `INSERT OR REPLACE INTO ${l.meta} (key, value) VALUES ('terms_at', ?)`,
        params: [new Date().toISOString()],
      },
    ]);
    const r = sumRows(res);
    return {
      terms: Number(res[0]!.rows[0]?.n ?? 0),
      added,
      removed,
      rowsRead: total.rowsRead + r.rowsRead,
      rowsWritten: total.rowsWritten + r.rowsWritten,
    };
  }

  /**
   * Streams every stored document in insertion (rowid) order, `pageSize` rows per round trip (backups / exports).
   * `after` resumes behind a rowid (see `exportPages()` for the position of each page).
   */
  async *export(o: number | ExportOptions = {}): AsyncGenerator<D[]> {
    for await (const page of this.exportPages(typeof o === 'number' ? { pageSize: o } : o))
      yield page.rows.map((x) => JSON.parse(x.body) as D);
  }

  /**
   * Streams the stored rows in rowid (insertion) order, one page per round trip: `{ rows, after }`, where `after` is
   * the position to resume from (pass it as `after` to continue behind this page). Bodies are the stored JSON text,
   * unparsed. Memory: one page.
   */
  async *exportPages(o: ExportOptions = {}): AsyncGenerator<{ rows: StoredRow[]; after: number }> {
    let after = Math.max(0, Math.floor(o.after ?? 0));
    for (;;) {
      const page = await this.exportRows(after, o.pageSize);
      if (!page.rows.length) return;
      after = page.rows.at(-1)!.rid;
      yield { rows: page.rows, after };
      if (page.next === null) return;
    }
  }

  /**
   * One page of stored rows with rowid > `after`, in rowid order (`limit` rows, default 1,000). `next` is the position
   * to continue from, or null when this page reached the end. Resumable: a rowid position stays valid while documents
   * are written (new documents get higher rowids; updates keep theirs).
   */
  async exportRows(after = 0, limit = 1000): Promise<{ rows: StoredRow[]; next: number | null; rowsRead: number }> {
    await this.ready();
    const n = Math.max(1, Math.floor(limit));
    const [r] = await this.driver.batch([
      {
        sql: `SELECT rid, id, body FROM ${this.layout.docs} WHERE rid > ? ORDER BY rid LIMIT ?`,
        params: [Math.max(0, Math.floor(after)), n],
      },
    ]);
    const rows = r!.rows.map((x) => ({ rid: Number(x.rid), id: String(x.id), body: String(x.body) }));
    return { rows, next: rows.length === n ? rows.at(-1)!.rid : null, rowsRead: r!.rowsRead };
  }

  /** Stored rows by id (rowid, id, stored JSON text), in the order of `ids`; missing ids are skipped. */
  async getRows(ids: readonly string[]): Promise<{ rows: StoredRow[]; rowsRead: number }> {
    await this.ready();
    if (!ids.length) return { rows: [], rowsRead: 0 };
    const [r] = await this.driver.batch([
      {
        sql: `SELECT d.rid, d.id, d.body FROM json_each(?) j JOIN ${this.layout.docs} d ON d.id = j.value ORDER BY j.key`,
        params: [JSON.stringify(ids.map(String))],
      },
    ]);
    return {
      rows: r!.rows.map((x) => ({ rid: Number(x.rid), id: String(x.id), body: String(x.body) })),
      rowsRead: r!.rowsRead,
    };
  }

  /**
   * Up to `n` stored rows at random positions of the rowid range (spot checks while moving a shard). One round trip
   * of `n` single-row statements; rows read ≈ n. Duplicates are dropped, so fewer may come back on small indexes.
   */
  async sampleRows(n: number, random: () => number = Math.random): Promise<{ rows: StoredRow[]; rowsRead: number }> {
    await this.ready();
    const l = this.layout;
    const [range] = await this.driver.batch([
      { sql: `SELECT (SELECT min(rid) FROM ${l.docs}) AS lo, (SELECT max(rid) FROM ${l.docs}) AS hi` },
    ]);
    const lo = Number(range!.rows[0]?.lo ?? 0);
    const hi = Number(range!.rows[0]?.hi ?? 0);
    let rowsRead = range!.rowsRead;
    const k = Math.max(0, Math.floor(n));
    if (!hi || !k) return { rows: [], rowsRead };
    const at = Array.from({ length: k }, () => lo + Math.floor(random() * (hi - lo + 1)));
    const res = await this.driver.batch(
      at.map((r) => ({ sql: `SELECT rid, id, body FROM ${l.docs} WHERE rid >= ? ORDER BY rid LIMIT 1`, params: [r] })),
    );
    const seen = new Map<number, StoredRow>();
    for (const x of res) {
      rowsRead += x.rowsRead;
      const row = x.rows[0];
      if (row) seen.set(Number(row.rid), { rid: Number(row.rid), id: String(row.id), body: String(row.body) });
    }
    return { rows: [...seen.values()], rowsRead };
  }

  /**
   * Whether documents can be rebuilt from their stored bodies (copying a shard, `reindex()`): true unless
   * `schema.stored` leaves out a field the index needs (text, filterable, facet, sortable or geo fields).
   */
  copyable(): boolean {
    const s = this.resolved;
    if (!s.stored) return true;
    const geo = s.source.geo;
    const need = [...s.textFields, ...s.filterable, ...s.facets, ...s.sortable, ...(geo ? [geo.lat, geo.lng] : [])];
    return need.every((f) => s.stored!.includes(f) || s.facets.has(f));
  }

  // ---------------------------------------------------------------------------------------------------- search ----

  async search(req: SearchRequest = {}): Promise<SearchResponse<D>> {
    const t0 = now();
    await this.ready();
    const s = this.resolved;
    const filters = normalizeFilters(s, req.filters);
    const near = checkNear(s, req.near);
    const sort = checkSort(s, req.sort, near);
    const facetFields = checkFacets(s, req.facets);
    const collapse = checkCollapse(s, req);
    const { limit, page, offset } = paging(req);
    const parsed = parseQuery(req.q, s.analyzer, { prefix: req.prefix });
    const key = queryKey(req);
    const after = req.cursor ? decodeCursor<CursorState>(key, req.cursor) : null;
    // Collapse: candidates (the first `depth` matches in result order) are grouped in JS; enough for the groups up to
    // the end of the page in most result sets (one deeper retry otherwise).
    let depth = collapse
      ? (collapse.depth ?? Math.min(MAX_COLLAPSE_DEPTH, Math.max(200, 5 * ((after?.g ?? offset) + limit + 1))))
      : 0;
    // Recency boosts default to "now": pin it (and the re-scoring window) for the whole cursor walk.
    const pinned = after?.t ?? Date.now();
    const ranking = resolveRanking(s, req, pinned);
    const fuzzy = req.fuzzy !== false;
    const stats = { rowsRead: 0, statements: 0, trips: 0 };
    const run = async (stmts: SqlStatement[]) => {
      const r = await this.driver.batch(stmts);
      stats.trips++;
      stats.statements += stmts.length;
      for (const x of r) stats.rowsRead += x.rowsRead;
      return r;
    };
    if (parsed.onlyStopWords) return this.empty(limit, t0, stats);

    let exp = this.expansion(parsed, new Map());
    const checks = fuzzy ? this.vocabChecks(parsed) : [];
    const ctx: QueryCtx = {
      parsed,
      filters,
      sort,
      facetFields,
      limit,
      offset,
      after,
      req,
      mode: after?.o ? 'or' : 'and',
      pinned,
      near,
      ranking: ranking && parsed.include.length && !sort.length ? ranking : null,
      disjunctive: disjunctiveFields(req, facetFields, filters),
      collapse: collapse ? { field: collapse.field } : null,
    };
    if (collapse) Object.assign(ctx, { limit: depth, offset: 0, after: null });

    let plan = this.plan(ctx, exp);
    let res = await run([...(checks.length ? [this.vocabStatement(checks)] : []), ...plan.statements]);
    if (checks.length) {
      const found = new Set(res[0]!.rows.map((r) => String(r.q)));
      res = res.slice(1);
      const missing = checks.filter((c) => !found.has(c.term));
      if (missing.length) {
        const corrections = await this.corrections(missing, run);
        if (corrections.size) {
          exp = this.expansion(parsed, corrections);
          plan = this.plan(ctx, exp);
          res = await run(plan.statements);
        }
      }
    }
    let out = plan.read(res);
    let lastRes = res; // results of the statements `out` was read from
    // Nothing matches every word: fall back to documents matching any of them (ranked by BM25).
    if (out.total === 0 && parsed.include.length > 1 && ctx.mode === 'and') {
      ctx.mode = 'or';
      plan = this.plan(ctx, exp);
      lastRes = await run(plan.statements);
      out = plan.read(lastRes);
    }
    // rankWindow: a narrow query (≤ window matches) with matches below the floor, or a broad query whose window couldn't
    // fill the page (its matches are mostly older): rank every match instead of returning a short page while `total`
    // counts more.
    if (
      out.fullRankNeeded ||
      (out.rankWindowed && !ctx.after && out.rows.length < ctx.limit && ctx.offset + out.rows.length < out.total)
    ) {
      // Counts and facets don't depend on the ranking: re-run only the hits statement.
      ctx.fullRank = true;
      plan = this.plan(ctx, exp);
      lastRes = [...lastRes];
      lastRes[plan.hitsAt] = (await run([plan.statements[plan.hitsAt]!]))[0]!;
      out = plan.read(lastRes);
    }
    // A broad sorted query: the window held only part of the matches. Sort all of them when affordable;
    // otherwise keep the window's order (approximate: the most recent matches, sorted).
    let sortExact = true;
    if (out.needsBroadSort) {
      // Cheapest first: nearest-first rings for a distance sort, or a walk of the first sort key's index (both stop
      // once the page is provably complete), else sort every match, else (too many matches) keep the window's order.
      // (Collapse fetches its candidates with the full sort.)
      const ring =
        ctx.near && ctx.sort[0]!.field === DISTANCE && !ctx.collapse
          ? await this.ringSort(ctx, exp, out.total, run)
          : null;
      const walk =
        !ring && out.total <= this.opts.sortScanLimit && !ctx.collapse
          ? this.walkSortPlan(ctx, exp, out.total, out.docs)
          : null;
      const walked = ring ?? (walk ? walk.read(await run(walk.statements)) : null);
      if (walked) out = { ...out, ...walked };
      else if (out.total <= this.opts.sortScanLimit) {
        const broad = this.broadSortPlan(ctx, exp);
        out = { ...out, ...broad.read(await run(broad.statements)) };
      } else sortExact = false;
    }

    let grouped: Grouped | null = null;
    if (collapse) {
      grouped = groupRows(out.rows, !out.hasMore && sortExact, after, offset, page, limit);
      // Too few groups among the candidates for this page: one retry with a deeper window.
      if (!grouped.exhausted && grouped.page.length < limit && !collapse.depth && depth < MAX_COLLAPSE_DEPTH) {
        depth = Math.min(MAX_COLLAPSE_DEPTH, depth * 5);
        ctx.limit = depth;
        plan = this.plan(ctx, exp);
        out = plan.read(await run(plan.statements));
        if (out.needsBroadSort && out.total <= this.opts.sortScanLimit) {
          const broad = this.broadSortPlan(ctx, exp);
          out = { ...out, ...broad.read(await run(broad.statements)) };
        }
        grouped = groupRows(
          out.rows,
          !out.hasMore && (!out.needsBroadSort || out.total <= this.opts.sortScanLimit),
          after,
          offset,
          page,
          limit,
        );
      }
    }
    const matcher = makeMatcher(exp.matchTerms, exp.prefixes);
    const shownRows = grouped ? grouped.page.map((x) => x.row) : out.rows;
    const withMode = (c: CursorState): CursorState => (ctx.mode === 'or' ? { ...c, o: 1 } : c);
    const hits: SearchHit<D>[] = shownRows.map((row, i) => {
      const body = JSON.parse(String(row.body)) as D;
      const hit: SearchHit<D> = { id: String(row.id), score: row.score };
      const shown = project(storedPart(s, body), req.fields);
      if (shown) hit.doc = shown;
      if (sort.length)
        hit.sort = (row.sort ?? []).map((v, i) =>
          sort[i]!.field === DISTANCE && typeof v === 'number' ? Math.round(Math.sqrt(v) * 1000) / 1000 : v,
        );
      if (near) {
        const pt = pointOf(s, body);
        if (pt) hit.distanceKm = Math.round(distanceKm(near, pt[0], pt[1]) * 1000) / 1000;
      }
      if (grouped) {
        const g = grouped.page[i]!;
        hit.group = { value: g.value, count: g.count };
        if (req.hitCursors) hit.cursor = encodeCursor(key, withMode({ ...row.cursor, g: grouped.start + i + 1 }));
      } else if (req.hitCursors) hit.cursor = encodeCursor(key, withMode(row.cursor));
      Object.assign(hit, annotate(body, s.textFields, s.analyzer, matcher, req));
      return hit;
    });
    const total = grouped ? grouped.total : Math.max(out.total, offset + hits.length);
    const pages = Math.max(1, Math.ceil(total / limit));
    if (!grouped && !after && !hits.length && page > 1 && out.total > 0 && page > pages)
      return this.search({ ...req, page: pages });
    const last = out.rows.at(-1);
    let cursor = last && out.hasMore ? encodeCursor(key, withMode(last.cursor)) : null;
    if (grouped) {
      const lg = grouped.page.at(-1);
      cursor =
        lg && grouped.more
          ? encodeCursor(key, withMode({ ...lg.row.cursor, g: grouped.start + grouped.page.length }))
          : null;
    }
    const response: SearchResponse<D> = {
      hits,
      facets: out.facets,
      total,
      totalExact: grouped ? grouped.exhausted : out.totalExact,
      facetsExact: out.facetsExact,
      ...(grouped ? { collapseExact: grouped.exhausted } : {}),
      page: after ? 0 : grouped ? Math.floor(grouped.start / limit) + 1 : page,
      pages,
      limit,
      cursor,
      took: ms(now() - t0),
      version: out.version,
      meta: {
        rowsRead: stats.rowsRead,
        statements: stats.statements,
        roundTrips: stats.trips,
        ...(ctx.mode === 'or' ? { fallback: true } : {}),
        ...(sortExact ? {} : { sortExact: false }),
        ...(grouped ? { matches: out.total } : {}),
        ...(out.rankWindowed ? { rankWindowed: true } : {}),
      },
    };
    if (exp.corrections.size) response.suggestion = this.suggestion(parsed, exp.corrections);
    this.version = out.version;
    return response;
  }

  private empty(limit: number, t0: number, stats: { rowsRead: number; statements: number }): SearchResponse<D> {
    return {
      hits: [],
      facets: {},
      total: 0,
      totalExact: true,
      facetsExact: true,
      page: 1,
      pages: 1,
      limit,
      cursor: null,
      took: ms(now() - t0),
      version: this.version,
      meta: { ...stats },
    };
  }

  private suggestion(p: ParsedQuery, corrections: Map<string, string>): string {
    return p.include
      .map((t) =>
        t.terms.some((x) => corrections.has(x))
          ? t.terms.map((x) => (corrections.has(x) ? surfaceForm(normalize(t.raw), corrections.get(x)!) : x)).join(' ')
          : t.raw,
      )
      .join(' ');
  }

  /** Query terms worth checking against the vocabulary (typo candidates). */
  private vocabChecks(p: ParsedQuery): Array<{ term: string; prefix: boolean }> {
    const out: Array<{ term: string; prefix: boolean }> = [];
    for (const t of p.include) {
      if (t.phrase) continue;
      const term = t.terms[0]!;
      if (!typoBudget(term.length)) continue;
      out.push({ term, prefix: t.prefix });
    }
    return out.slice(0, 16);
  }

  private vocabStatement(checks: Array<{ term: string; prefix: boolean }>): SqlStatement {
    const l = this.layout;
    const parts: string[] = [];
    const params: unknown[] = [];
    for (const c of checks) {
      if (c.prefix) {
        parts.push(`SELECT * FROM (SELECT ? AS q FROM ${l.vocab} WHERE term >= ? AND term < ? LIMIT 1)`);
        params.push(c.term, c.term, c.term + '￿');
      } else {
        parts.push(`SELECT ? AS q FROM ${l.vocab} WHERE term = ?`);
        params.push(c.term, c.term);
      }
    }
    return { sql: parts.join(' UNION ALL '), params };
  }

  /**
   * Finds corrections for missing terms: the vocabulary terms sharing a symmetric-delete key with the typed word (one
   * statement per word, a few B-tree ranges), or — on an index never refreshed — a bounded scan of the live vocabulary.
   */
  private async corrections(
    missing: Array<{ term: string }>,
    run: (s: SqlStatement[]) => Promise<SqlResult[]>,
  ): Promise<Map<string, string>> {
    const l = this.layout;
    const firstLetter = this.opts.firstLetterTypos;
    const stmts: SqlStatement[] = [{ sql: `SELECT value FROM ${l.meta} WHERE key = 'terms_at'` }];
    for (const m of missing) {
      const b = typoBudget(m.term.length);
      stmts.push({
        sql:
          `SELECT term, df FROM ${l.terms} WHERE (lead, len, term) IN (SELECT DISTINCT substr(term, 1, 1), length(term), term FROM ${l.tkeys} ` +
          `WHERE key IN (SELECT value FROM json_each(?)) AND d <= ? AND length(term) BETWEEN ? AND ?)`,
        params: [JSON.stringify([...deleteKeys(m.term, b).keys()]), b, m.term.length - b, m.term.length + b],
      });
    }
    const res = await run(stmts);
    const out = new Map<string, string>();
    if (res[0]!.rows.length) {
      missing.forEach((m, i) => {
        const cands = res[i + 1]!.rows.map((r) => ({ term: String(r.term), df: Number(r.df) }));
        const best = bestCorrection(m.term, cands, { firstLetter });
        if (best) out.set(m.term, best.term);
      });
      return out;
    }
    // Never refreshed: scan the live vocabulary (fts5vocab, ordered by term) for terms with the same first letter; for
    // words nothing corrects that way, one more scan for an inserted or swapped first letter (terms starting with
    // the typed second letter). A substituted or dropped first letter needs the refreshed keys.
    const scan = (from: string, len: number): SqlStatement => {
      const b = typoBudget(len);
      return {
        sql: `SELECT term, max(doc) AS df FROM (SELECT term, doc FROM ${l.vcol} WHERE term >= ? AND term < ? AND col != 'kw' LIMIT 20000) WHERE length(term) BETWEEN ? AND ? GROUP BY term`,
        params: [from, from + '\uffff', len - b, len + b],
      };
    };
    const rows = (r: SqlResult) => r.rows.map((x) => ({ term: String(x.term), df: Number(x.df) }));
    const same = await run(missing.map((m) => scan(String.fromCodePoint(m.term.codePointAt(0)!), m.term.length)));
    missing.forEach((m, i) => {
      const best = bestCorrection(m.term, rows(same[i]!));
      if (best) out.set(m.term, best.term);
    });
    const cross = firstLetter
      ? missing.filter((m) => !out.has(m.term) && [...m.term].length >= FIRST_LETTER_MIN_LENGTH)
      : [];
    if (cross.length) {
      const res2 = await run(cross.map((m) => scan([...m.term][1]!, m.term.length)));
      cross.forEach((m, i) => {
        const best = bestCorrection(m.term, rows(res2[i]!), { firstLetter });
        if (best) out.set(m.term, best.term);
      });
    }
    return out;
  }

  private expansion(p: ParsedQuery, corrections: Map<string, string>): Expansion {
    const s = this.resolved;
    const matchTerms = new Set<string>();
    const prefixes: string[] = [];
    const alts = p.include.map((t) => {
      if (t.phrase) {
        t.terms.forEach((x) => matchTerms.add(x));
        return [ftsQuote(t.terms.join(' '))];
      }
      const base = t.terms[0]!;
      const fixed = corrections.get(base);
      const prefix = t.prefix && (fixed ?? base).length >= this.opts.minPrefixLength;
      const words = [fixed ?? base, ...s.analyzer.synonyms(base)];
      if (fixed) words.push(...s.analyzer.synonyms(fixed));
      const out: string[] = [];
      for (const w of new Set(words)) {
        matchTerms.add(w);
        if (prefix && w !== base && !fixed) out.push(ftsQuote(w));
        else if (prefix) {
          // Exact term and its completions as separate phrases: BM25 then counts an exact match twice, so
          // "engineer" outranks "engineering" for a query still being typed.
          out.push(ftsQuote(w), `${ftsQuote(w)}*`);
          prefixes.push(w);
        } else out.push(ftsQuote(w));
      }
      return out;
    });
    return { alts, corrections, matchTerms, prefixes };
  }

  /** The FTS5 MATCH expression, or null when the query has no text and no keyword filters. */
  private matchExpr(ctx: QueryCtx, exp: Expansion): string | null {
    const l = this.layout;
    const cols = `{${l.textCols.join(' ')}}`;
    const positive: string[] = [];
    const negative: string[] = [];
    if (exp.alts.length) {
      const groups = exp.alts.map((a) => (a.length > 1 ? `(${a.join(' OR ')})` : a[0]!));
      positive.push(`${cols} : (${groups.join(ctx.mode === 'or' ? ' OR ' : ' AND ')})`);
    }
    for (const f of ctx.filters) {
      if (f.op === 'range') continue;
      const toks = f.values.map((v) => ftsQuote(kwToken(f.field, v)));
      if (f.op === 'not') negative.push(`kw : (${toks.join(' OR ')})`);
      else positive.push(`kw : (${toks.join(f.op === 'any' ? ' OR ' : ' AND ')})`);
    }
    if (ctx.near) {
      // Index-friendly pre-filter: the geohash cells covering the radius (exact distance checked on columns).
      const cells = coverCells(ctx.near);
      if (cells) positive.push(`kw : (${cells.map((c) => ftsQuote(kwToken(GEO_FIELD, c))).join(' OR ')})`);
    }
    for (const t of ctx.parsed.exclude) negative.push(`${cols} : ${ftsQuote(t.terms.join(' '))}`);
    if (!positive.length && !negative.length) return null;
    if (!positive.length) positive.push(`kw : ${ALL_TOKEN}`);
    let e = positive.map((p) => `(${p})`).join(' AND ');
    if (negative.length) e = `(${e}) NOT (${negative.map((n) => `(${n})`).join(' OR ')})`;
    return e;
  }

  /** Column-level conditions: range filters and the `near` radius (equirectangular distance, literals inlined). */
  private rangeSql(ctx: QueryCtx, alias: string, params: unknown[]): string {
    const parts: string[] = [];
    if (ctx.near) {
      const g = this.resolved.source.geo!;
      const lat = `${alias}.${this.layout.sortCols.get(g.lat)!}`;
      const lng = `${alias}.${this.layout.sortCols.get(g.lng)!}`;
      parts.push(`${distance2Sql(ctx.near, lat, lng)} <= ${ctx.near.radiusKm * ctx.near.radiusKm}`);
    }
    for (const f of ctx.filters as RangeFilter[]) {
      if (f.op !== 'range') continue;
      const c = `${alias}.${this.layout.sortCols.get(f.field)!}`;
      for (const [k, op] of [
        ['gt', '>'],
        ['gte', '>='],
        ['lt', '<'],
        ['lte', '<='],
      ] as const) {
        if (f[k] === undefined) continue;
        parts.push(`${c} ${op} ?`);
        params.push(f[k]);
      }
    }
    return parts.join(' AND ');
  }

  /**
   * Documents with rowids in [r, mx] now: from the histogram of the last `refreshStats()` (rowids at or below its
   * highest) plus the documents inserted since (above it); until the first refresh, the rowid density over [mn, mx].
   */
  private docsSpanned(r: number, mx: number, mn: number, docs: number): number {
    const d = this.density?.value;
    if (!d) return ((mx - r + 1) * docs) / Math.max(1, mx - mn + 1);
    const fresh = Math.max(0, mx - d.hi); // rowids assigned since the refresh
    const added = Math.min(fresh, Math.max(0, docs - d.docs));
    if (r > d.hi) return fresh ? ((mx - r + 1) * added) / fresh : 0;
    return d.above(r) + added;
  }

  /**
   * The rowid below which broad queries aren't ranked: stored by `refreshRankWindow()`, else estimated from the rowid
   * density (`max − N × span / docs`; ≤ the smallest rowid when the index holds at most N documents).
   */
  private rankFloorSql(): string {
    const l = this.layout;
    const n = this.opts.rankWindow; // an integer: inlined, so the expression can sit anywhere in a statement
    const mx = `(SELECT max(rid) FROM ${l.docs})`;
    return (
      `CAST(coalesce((SELECT value FROM ${l.meta} WHERE key = '${rankFloorKey(n)}'), ` +
      `${mx} - ${n} * (${mx} - (SELECT min(rid) FROM ${l.docs}) + 1) / max(1, (SELECT value FROM ${l.meta} WHERE key = 'docs'))) AS INTEGER)`
    );
  }

  private weights(): string {
    return `bm25(${[...this.resolved.weights.map((w) => w.toFixed(4)), '0'].join(', ')})`;
  }

  /**
   * The window part of a search: the `window` most recent matches give the count (exact, or extrapolated over the id
   * range) and facet counts (exact, scaled, or the precomputed whole-index counts for unfiltered queries). `ctx` may
   * carry relaxed filters (a disjunctive facet is counted under every filter except its own).
   */
  private windowPart(
    ctx: QueryCtx,
    exp: Expansion,
    facetFields: readonly string[],
    /** Also read the rankWindow floor (rf), to tell whether a narrow query has matches below it. */
    rankFloor = false,
    /** Also read the search meta (version, docs, facets_at) as header columns: no separate meta statement. */
    withMeta = false,
  ): WindowPart {
    const l = this.layout;
    const W = this.opts.window;
    const m = this.matchExpr(ctx, exp);
    const hasRange = ctx.filters.some((f) => f.op === 'range') || !!ctx.near;
    const wp: unknown[] = [];
    let windowSql: string;
    if (m) {
      const rs = hasRange ? this.rangeSql(ctx, 'd', wp) : '';
      windowSql = hasRange
        ? `SELECT f.rowid AS rid FROM ${l.fts} f CROSS JOIN ${l.docs} d ON d.rid = f.rowid WHERE ${l.fts} MATCH ? AND ${rs} ORDER BY f.rowid DESC LIMIT ?`
        : `SELECT f.rowid AS rid FROM ${l.fts} f WHERE ${l.fts} MATCH ? ORDER BY f.rowid DESC LIMIT ?`;
      if (hasRange) wp.unshift(m);
      else wp.push(m);
      wp.push(W + 1);
    } else {
      const rs = this.rangeSql(ctx, 'd', wp);
      windowSql = `SELECT d.rid AS rid FROM ${l.docs} d ${rs ? `WHERE ${rs}` : ''} ORDER BY d.rid DESC LIMIT ?`;
      wp.push(W + 1);
    }
    const facetLimit = ctx.req.facetLimit ?? DEFAULT_FACET_LIMIT;
    const unfiltered = !m && !hasRange;
    // Precomputed whole-index facets serve an unfiltered query; once we know they exist, skip the window entirely.
    const useStats = unfiltered && facetFields.length > 0;
    // (Only when the index was last seen larger than the window: a small index is counted exactly in the window.)
    const windowFacets = facetFields.length > 0 && !(useStats && this.statsKnown && this.lastDocs > W);
    const needWindow = !unfiltered || windowFacets;
    const statements: SqlStatement[] = [];
    let atWindow = -1;
    let atStats = -1;
    const metaCol = (k: string) => `(SELECT value FROM ${l.meta} WHERE key = '${k}') AS m_${k}`;
    // The density histogram is read only when this isolate's copy may be stale, and then only by a broad query (a CASE
    // branch not taken reads nothing): searches read no extra rows once it is cached.
    const densityStale = withMeta && (!this.density || this.density.at !== this.lastStatsAt);
    const extra = [
      ...(withMeta ? META_KEYS.map(metaCol) : []),
      ...(rankFloor ? [`${this.rankFloorSql()} AS rf`] : []),
      ...(densityStale
        ? [
            `CASE WHEN count(*) > ${W} THEN coalesce((SELECT value FROM ${l.meta} WHERE key = 'density'), '') END AS m_density`,
          ]
        : []),
    ];
    const head = [`(SELECT max(rid) FROM ${l.docs}) AS mx, (SELECT min(rid) FROM ${l.docs}) AS mn`, ...extra].join(
      ', ',
    );
    const headNulls = ['NULL, NULL, NULL', ...extra.map(() => 'NULL')].join(', ');
    if (needWindow) {
      let wsql: string;
      if (windowFacets) {
        // One pass over the window extracts every facet value (json_each only for array-valued fields).
        const fs = facetSql(facetFields, `(${windowSql}) m JOIN ${l.docs} d ON d.rid = m.rid`);
        wsql = `WITH ${fs.cte} SELECT 'n' AS k, NULL AS v, count(*) AS n, min(rid) AS r, ${head} FROM fv`;
        facetFields.forEach((_, i) => {
          wsql += ` UNION ALL SELECT k, v, n, ${headNulls} FROM (${fs.group(i)} ORDER BY 3 DESC, 2 LIMIT ?)`;
        });
      } else wsql = `SELECT 'n' AS k, NULL AS v, count(*) AS n, min(rid) AS r, ${head} FROM (${windowSql})`;
      atWindow = statements.length;
      statements.push({ sql: wsql, params: [...wp, ...(windowFacets ? facetFields.map(() => facetLimit) : [])] });
    }
    if (useStats) {
      atStats = statements.length;
      statements.push({
        sql: `SELECT field AS k, value AS v, n FROM ${l.facets} WHERE field IN (SELECT value FROM json_each(?)) ORDER BY n DESC, value`,
        params: [JSON.stringify(facetFields)],
      });
    }
    const read = (res: SqlResult[], meta: Map<string, unknown>): WindowResult => {
      const docs = Number(meta.get('docs') ?? 0);
      const win = atWindow >= 0 ? res[atWindow]!.rows : [];
      const head = win.find((x) => x.k === 'n') ?? { n: docs, r: 0, mx: 0, mn: 0, rf: null };
      const n = Number(head.n);
      const complete = atWindow >= 0 ? n <= W : docs <= W;
      let total: number;
      let totalExact = true;
      if (unfiltered) total = docs;
      else if (complete) total = n;
      else {
        // Extrapolate from the window: W matches among the documents with rids in [r, mx] → the same share of all docs.
        const spanned = this.docsSpanned(Number(head.r), Number(head.mx), Number(head.mn), docs);
        total = Math.round((W * docs) / Math.max(W, spanned));
        total = Math.max(W + 1, Math.min(total, docs));
        totalExact = false;
      }
      let facets: Record<string, Record<string, number>> = {};
      let facetsExact = complete;
      const statsRows = atStats >= 0 ? res[atStats]!.rows : [];
      const hasStats = useStats && meta.get('facets_at') != null;
      facetFields.forEach((f, i) => {
        const rows =
          hasStats && (!complete || atWindow < 0)
            ? statsRows.filter((x) => x.k === f)
            : win.filter((x) => x.k === `f${i}`);
        facets[f] = topValues(
          rows.map((x) => [String(x.v), Number(x.n)] as [string, number]),
          facetLimit,
        );
      });
      if (!complete && !hasStats) {
        facets = scaleFacets(facets, total / W);
        facetsExact = false;
      }
      if (hasStats && (!complete || atWindow < 0)) facetsExact = false; // as of the last refreshStats()
      const belowFloor = rankFloor && complete && n > 0 && Number(head.r) <= Number(head.rf ?? 0);
      return { total, totalExact, facets, facetsExact, complete, belowFloor };
    };
    const meta = (res: SqlResult[]): Map<string, unknown> | null => {
      const h = withMeta && atWindow >= 0 ? res[atWindow]!.rows.find((x) => x.k === 'n') : undefined;
      if (!h) return null;
      const m = new Map<string, unknown>(META_KEYS.map((k) => [k, h[`m_${k}`]]));
      if (h.m_density != null) m.set('density', h.m_density); // '' = read, none stored
      return m;
    };
    return { m, hasRange, windowSql, wp, statements, read, meta, hasHeader: withMeta && atWindow >= 0 };
  }

  /** Builds the statements of one search and a reader for their results. */
  private plan(ctx: QueryCtx, exp: Expansion): Plan {
    const l = this.layout;
    const stmts: SqlStatement[] = [];
    const hasText = exp.alts.length > 0;

    // 1. meta (data version, document count, facets_at): three scalar columns of the main window statement's header
    //    row, or a statement of its own when there is no window statement (one statement fewer per search).
    // 2. window: count, id range, facets. Disjunctive facets get their own window under relaxed filters (same trip).
    const disjunctive = ctx.disjunctive;
    // Text queries under rankWindow also read the window floor, to tell whether a narrow query has older matches.
    const rankWindowed = hasText && !ctx.sort.length && this.opts.rankWindow > 0 && !ctx.fullRank;
    const main = this.windowPart(
      ctx,
      exp,
      ctx.facetFields.filter((f) => !disjunctive.includes(f)),
      rankWindowed,
      true,
    );
    const { m, hasRange, windowSql, wp } = main;
    let atMeta = -1;
    if (!main.hasHeader) {
      atMeta = stmts.length;
      stmts.push({
        sql: `SELECT key, value FROM ${l.meta} WHERE key IN (${META_KEYS.map((k) => `'${k}'`).join(', ')})`,
      });
    }
    const parts: Array<{ part: WindowPart; at: number }> = [{ part: main, at: stmts.length }];
    stmts.push(...main.statements);
    for (const f of disjunctive) {
      const part = this.windowPart({ ...ctx, filters: withoutField(ctx.filters, f) }, exp, [f]);
      parts.push({ part, at: stmts.length });
      stmts.push(...part.statements);
    }
    const at = { hits: -1 };

    // 3. hits.
    const hp: unknown[] = [];
    const take = ctx.limit + 1;
    const skip = ctx.after ? 0 : ctx.offset;
    let hitsSql: string;
    let kind: 'rank' | 'rid' | 'sort';
    const bodyCols = `d.id AS id, d.body AS body${ctx.collapse ? `, ${groupExpr(ctx.collapse.field)} AS g` : ''}`;
    if (ctx.sort.length) {
      kind = 'sort';
      const sortCols = ctx.sort.map((k) => this.sortExpr(ctx, k.field));
      const sel = sortCols.map((c, i) => `${c} AS s${i}`).join(', ');
      const cur = ctx.after ? this.sortCursorSql(ctx, ctx.sort, ctx.after, hp) : '';
      const order = this.sortOrder(ctx, ctx.sort);
      if (m) {
        // Narrow plan: sort the window (exact when the window holds every match; checked when reading).
        const ip: unknown[] = [...wp];
        const inner = windowSql;
        hitsSql = `WITH m AS MATERIALIZED (${inner}) SELECT d.rid AS rid, ${bodyCols}, ${sel} FROM m JOIN ${l.docs} d ON d.rid = m.rid ${cur ? `WHERE ${cur}` : ''} ORDER BY ${order} LIMIT ? OFFSET ?`;
        hp.unshift(...ip);
      } else {
        const rp: unknown[] = [];
        const rs = this.rangeSql(ctx, 'd', rp);
        const where = [rs, cur].filter(Boolean).join(' AND ');
        hitsSql = `SELECT d.rid AS rid, ${bodyCols}, ${sel} FROM ${l.docs} d ${where ? `WHERE ${where}` : ''} ORDER BY ${order} LIMIT ? OFFSET ?`;
        hp.unshift(...rp);
      }
      hp.push(take, skip);
    } else if (hasText) {
      kind = 'rank';
      const rp: unknown[] = [];
      const rs = hasRange ? this.rangeSql(ctx, 'd2', rp) : '';
      // With boosts, the top `depth` BM25 candidates are re-scored in JS (cursor and offset applied there).
      const boosted = ctx.ranking;
      const cur = ctx.after && !boosted ? `AND (f.rank > ? OR (f.rank = ? AND f.rowid > CAST(? AS INTEGER)))` : '';
      const curP = ctx.after && !boosted ? [ctx.after.s ?? 0, ctx.after.s ?? 0, ctx.after.r] : [];
      const boostCols = boosted ? boosted.fields.map((f, i) => `, d.${l.sortCols.get(f)!} AS b${i}`).join('') : '';
      const from = hasRange ? `${l.fts} f CROSS JOIN ${l.docs} d2 ON d2.rid = f.rowid` : `${l.fts} f`;
      // FTS5 only uses INTEGER rowid constraints (JS numbers bind as REAL): cast, or the window isn't pushed down.
      // A narrow query (≤ W matches) with matches below the floor is re-ranked in full (see `read`).
      const rw = rankWindowed ? `AND f.rowid > ${this.rankFloorSql()}` : '';
      hitsSql =
        `SELECT h.rid AS rid, h.rank AS rank, ${bodyCols}${boostCols} FROM (SELECT f.rowid AS rid, f.rank AS rank FROM ${from} ` +
        `WHERE ${l.fts} MATCH ? AND f.rank MATCH ? ${rw} ${rs ? `AND ${rs}` : ''} ${cur} ORDER BY f.rank LIMIT ? OFFSET ?) h ` +
        `JOIN ${l.docs} d ON d.rid = h.rid ORDER BY h.rank, h.rid`;
      const lim = boosted ? [this.boostWindow(ctx, boosted), 0] : [take, skip];
      hp.push(m, this.weights(), ...rp, ...curP, ...lim);
    } else {
      kind = 'rid';
      const cur = ctx.after ? ctx.after.r : 0;
      if (m) {
        const rp: unknown[] = [];
        const rs = hasRange ? this.rangeSql(ctx, 'd2', rp) : '';
        const from = hasRange ? `${l.fts} f CROSS JOIN ${l.docs} d2 ON d2.rid = f.rowid` : `${l.fts} f`;
        hitsSql =
          `SELECT h.rid AS rid, ${bodyCols} FROM (SELECT f.rowid AS rid FROM ${from} WHERE ${l.fts} MATCH ? ${rs ? `AND ${rs}` : ''} ` +
          `AND f.rowid > CAST(? AS INTEGER) ORDER BY f.rowid LIMIT ? OFFSET ?) h JOIN ${l.docs} d ON d.rid = h.rid ORDER BY h.rid`;
        hp.push(m, ...rp, cur, take, skip);
      } else {
        const rp: unknown[] = [];
        const rs = this.rangeSql(ctx, 'd', rp);
        hitsSql = `SELECT d.rid AS rid, ${bodyCols} FROM ${l.docs} d WHERE d.rid > ? ${rs ? `AND ${rs}` : ''} ORDER BY d.rid LIMIT ? OFFSET ?`;
        hp.push(cur, ...rp, take, skip);
      }
    }
    at.hits = stmts.length;
    stmts.push({ sql: hitsSql, params: hp });

    const read = (res: SqlResult[]): PlanResult => {
      const meta =
        atMeta >= 0
          ? new Map(res[atMeta]!.rows.map((x) => [String(x.key), x.value]))
          : main.meta(res.slice(parts[0]!.at, parts[0]!.at + main.statements.length))!;
      if (meta.get('facets_at') != null) this.statsKnown = true;
      this.lastDocs = Number(meta.get('docs') ?? 0);
      this.lastStatsAt = meta.get('facets_at') == null ? null : String(meta.get('facets_at'));
      if (meta.has('density')) this.density = { at: this.lastStatsAt, value: parseDensity(meta.get('density')) };
      const windows = parts.map(({ part, at: i }) => part.read(res.slice(i, i + part.statements.length), meta));
      const { total, totalExact, complete, belowFloor } = windows[0]!;
      const facets: Record<string, Record<string, number>> = {};
      let facetsExact = true;
      for (const w of windows) {
        Object.assign(facets, w.facets);
        facetsExact &&= w.facetsExact;
      }
      // Requested order.
      const ordered = Object.fromEntries(ctx.facetFields.map((f) => [f, facets[f] ?? {}]));
      let hitRows = res[at.hits]!.rows;
      if (kind === 'rank' && ctx.ranking) {
        const rk = ctx.ranking;
        const scored = hitRows.map((x) => {
          const mult = boostMultiplier(rk, (f) => x[`b${rk.fields.indexOf(f)}`]);
          return { x, s: round(-Number(x.rank) * mult), r: Number(x.rid) };
        });
        scored.sort((a, b) => b.s - a.s || a.r - b.r); // s keeps 10 significant digits: ties are real ties
        const a = ctx.after;
        const from = a ? scored.findIndex((e) => e.s < (a.s ?? Infinity) || (e.s === a.s && e.r > a.r)) : ctx.offset;
        hitRows = (from < 0 ? [] : scored.slice(from)).map((e) => ({ ...e.x, boosted: e.s }));
      }
      const hasMore = hitRows.length > ctx.limit;
      const toRow = (x: Record<string, unknown>): PlanRow => {
        const rid = Number(x.rid);
        if (kind === 'rank' && ctx.ranking) {
          const sc = Number(x.boosted);
          const cur: CursorState = { r: rid, s: sc, t: ctx.pinned, d: this.boostWindow(ctx, ctx.ranking) };
          return { id: String(x.id), body: x.body, score: sc, cursor: cur };
        }
        if (kind === 'rank') {
          const rank = Number(x.rank);
          return { id: String(x.id), body: x.body, score: round(-rank), cursor: { r: rid, s: rank } as CursorState };
        }
        if (kind === 'sort') {
          const sv = ctx.sort.map((_, i) => (x[`s${i}`] ?? null) as number | string | null);
          return { id: String(x.id), body: x.body, score: 0, sort: sv, cursor: { r: rid, v: sv } as CursorState };
        }
        return { id: String(x.id), body: x.body, score: 0, cursor: { r: rid } as CursorState };
      };
      const rows = hitRows.slice(0, ctx.limit).map((x): PlanRow => ({ ...toRow(x), g: x.g }));
      return {
        rows,
        hasMore,
        total,
        totalExact,
        facets: ordered,
        facetsExact,
        version: String(meta.get('version') ?? '0'),
        docs: this.lastDocs,
        needsBroadSort: kind === 'sort' && !!m && !complete,
        rankWindowed: rankWindowed && !complete,
        // narrow, but some matches lie below the floor: rank all of them (≤ W, cheap) instead
        fullRankNeeded: belowFloor,
      };
    };
    return { statements: stmts, read, hitsAt: at.hits };
  }

  /**
   * Exact nearest-first sort for broad `near` queries: sorts only the matches within a smaller circle whose area is
   * expected to hold ≈ 3 × the page (from the estimated match count over the whole radius, assuming even density;
   * a cursor page starts the circle at the cursor's distance), with the geohash cell pre-filter of that smaller
   * circle. A full page from it is exact — everything outside is farther. A short page widens the circle once (×4
   * area); after that (or when the circle would be the whole radius) null: the caller sorts every match.
   */
  private async ringSort(
    ctx: QueryCtx,
    exp: Expansion,
    total: number,
    run: (s: SqlStatement[]) => Promise<SqlResult[]>,
  ): Promise<Partial<PlanResult> | null> {
    const near = ctx.near!;
    const full2 = near.radiusKm * near.radiusKm;
    const need = (ctx.after ? 0 : ctx.offset) + ctx.limit + 1;
    const from2 = ctx.after ? Math.max(0, Number(ctx.after.v?.[0] ?? 0)) : 0; // cursor: squared distance
    let frac = (3 * need) / Math.max(1, total);
    for (let attempt = 0; attempt < 2; attempt++, frac *= 4) {
      const r2 = from2 + frac * full2;
      if (r2 >= full2) return null;
      const plan = this.broadSortPlan({ ...ctx, near: { ...near, radiusKm: Math.sqrt(r2) } }, exp);
      const r = plan.read(await run(plan.statements));
      if (r.hasMore) return r; // limit + 1 hits within the smaller circle: the page is complete
    }
    return null;
  }

  /**
   * Exact sort for broad queries by walking the first sort key's B-tree index in order (from the cursor's value on, so
   * cursor pages don't re-read earlier pages), keeping the entries whose rowid is among the FTS5 matches, until the
   * page is full: rows read ≈ matches (the FTS5 rowid list, built once) + walked index entries + the page's documents,
   * instead of ≈ 3–4 × matches for sorting every match. At most `cap` entries are walked (≈ 3 × the entries expected
   * to hold a page at the query's estimated match density). The same statement counts the index entries up to the
   * page's last first-key value: when that count is within `cap`, every entry that could sort before the page end was
   * examined (ties included) and the page is exact. Otherwise — a short page, matches with a NULL key, a too-low
   * estimate — `read` returns null and the caller sorts every match. Null (not applicable) when the first key has no
   * index or is `_distance`, or when the walk can't beat a full sort.
   * (Probing FTS5 per walked rowid instead of checking membership in the match list re-reads the terms' doclists each
   * time and measured 100× slower.)
   */
  private walkSortPlan(
    ctx: QueryCtx,
    exp: Expansion,
    total: number,
    docs: number,
  ): { statements: SqlStatement[]; read: (r: SqlResult[]) => Partial<PlanResult> | null } | null {
    const l = this.layout;
    const first = ctx.sort[0]!;
    if (first.field === DISTANCE || !l.indexed.has(first.field)) return null;
    const take = ctx.limit + 1;
    const skip = ctx.after ? 0 : ctx.offset;
    const cap = Math.ceil((3 * (take + skip) * Math.max(docs, total)) / Math.max(1, total)) + 64;
    if (cap > 2 * total) return null; // a full sort reads ≈ 3 rows per match: cheaper for sparse matches
    const v0 = ctx.after?.v?.[0];
    if (ctx.after && (v0 === null || v0 === undefined)) return null; // resuming inside the NULL run
    const col = `d.${l.sortCols.get(first.field)!}`;
    const desc = first.dir === 'desc';
    const index = `${l.docs} d INDEXED BY ${l.docs}_${l.sortCols.get(first.field)!}`;
    const start = ctx.after ? ` AND ${col} ${desc ? '<=' : '>='} ?` : '';
    const p: unknown[] = [];
    if (ctx.after) p.push(v0);
    p.push(cap, this.matchExpr(ctx, exp)!);
    const rs = this.rangeSql(ctx, 'd', p);
    const cur = ctx.after ? this.sortCursorSql(ctx, ctx.sort, ctx.after, p) : '';
    p.push(take, skip);
    if (ctx.after) p.push(v0);
    p.push(cap + 1);
    const rest = ctx.sort.slice(1);
    const sel = rest.map((k, i) => `, ${this.sortExpr(ctx, k.field)} AS s${i + 1}`).join('');
    const order = (a: string, first0: string) =>
      [
        `${first0} ${desc ? 'DESC' : 'ASC'}`,
        ...rest.map((k, i) => {
          const c = a ? `${a}.s${i + 1}` : this.sortExpr(ctx, k.field);
          return k.dir === 'desc' ? `${c} DESC` : `${c} IS NULL, ${c}`;
        }),
        `${a || 'w'}.rid`,
      ].join(', ');
    const where = [`w.rid IN (SELECT rowid FROM ${l.fts} WHERE ${l.fts} MATCH ?)`, rs, cur]
      .filter(Boolean)
      .join(' AND ');
    // CROSS JOIN keeps the walk as the outer loop, so the ORDER BY … LIMIT stops early (partial sort on the first key).
    const sql =
      `WITH h AS (SELECT w.rid AS rid, w.s AS s0${sel} FROM (SELECT d.rid AS rid, ${col} AS s FROM ${index} ` +
      `WHERE ${col} IS NOT NULL${start} ORDER BY ${col} ${desc ? 'DESC' : 'ASC'} LIMIT ?) w ` +
      `CROSS JOIN ${l.docs} d ON d.rid = w.rid WHERE ${where} ORDER BY ${order('', 'w.s')} LIMIT ? OFFSET ?) ` +
      `SELECT * FROM (SELECT 'h' AS k, h.rid AS rid, d.id AS id, d.body AS body, h.s0 AS s0${rest.map((_, i) => `, h.s${i + 1} AS s${i + 1}`).join('')} ` +
      `FROM h JOIN ${l.docs} d ON d.rid = h.rid ORDER BY ${order('h', 'h.s0')}) ` +
      `UNION ALL SELECT 'w', (SELECT count(*) FROM (SELECT 1 FROM ${index} WHERE ${col} IS NOT NULL${start} ` +
      `AND ${col} ${desc ? '>=' : '<='} (SELECT ${desc ? 'min' : 'max'}(s0) FROM h) LIMIT ?)), NULL, NULL, NULL${rest.map(() => ', NULL').join('')}`;
    return {
      statements: [{ sql, params: p }],
      read: (res) => {
        const rows = res[0]!.rows;
        const hitRows = rows.filter((x) => x.k === 'h');
        const upTo = Number(rows.find((x) => x.k === 'w')?.rid ?? Infinity);
        // full page, and every index entry up to the page's last first-key value was within the walk
        if (hitRows.length < take || !(upTo <= cap)) return null;
        return {
          hasMore: true,
          rows: hitRows.slice(0, ctx.limit).map((x) => {
            const sv = ctx.sort.map((_, i) => (x[`s${i}`] ?? null) as number | string | null);
            return { id: String(x.id), body: x.body, score: 0, sort: sv, cursor: { r: Number(x.rid), v: sv } };
          }),
          needsBroadSort: false,
        };
      },
    };
  }

  /**
   * Exact sort for broad queries: every match (FTS5 scan) joined to its sort columns, sorted. Rows read ≈ 2 × matches.
   * (Walking the sort index and probing FTS5 per row looks cheaper on paper, but each FTS5 rowid probe re-reads the
   * terms' doclists, which measured 100× slower.)
   */
  private broadSortPlan(
    ctx: QueryCtx,
    exp: Expansion,
  ): { statements: SqlStatement[]; read: (r: SqlResult[]) => Partial<PlanResult> } {
    const l = this.layout;
    const m = this.matchExpr(ctx, exp)!;
    const sel = ctx.sort.map((k, i) => `${this.sortExpr(ctx, k.field)} AS s${i}`).join(', ');
    const p: unknown[] = [m];
    const rs = this.rangeSql(ctx, 'd', p);
    const cur = ctx.after ? this.sortCursorSql(ctx, ctx.sort, ctx.after, p) : '';
    p.push(ctx.limit + 1, ctx.after ? 0 : ctx.offset);
    const where = [`d.rid IN (SELECT rowid FROM ${l.fts} WHERE ${l.fts} MATCH ?)`, rs, cur]
      .filter(Boolean)
      .join(' AND ');
    const g = ctx.collapse ? `, ${groupExpr(ctx.collapse.field)} AS g` : '';
    const sql = `SELECT d.rid AS rid, d.id AS id, d.body AS body${g}, ${sel} FROM ${l.docs} d WHERE ${where} ORDER BY ${this.sortOrder(ctx, ctx.sort)} LIMIT ? OFFSET ?`;
    return {
      statements: [{ sql, params: p }],
      read: (res) => {
        const hitRows = res[0]!.rows;
        return {
          hasMore: hitRows.length > ctx.limit,
          rows: hitRows.slice(0, ctx.limit).map((x) => {
            const sv = ctx.sort.map((_, i) => (x[`s${i}`] ?? null) as number | string | null);
            return { id: String(x.id), body: x.body, score: 0, sort: sv, cursor: { r: Number(x.rid), v: sv }, g: x.g };
          }),
          needsBroadSort: false,
        };
      },
    };
  }

  /** ORDER BY for sort keys: nulls last in both directions, then insertion order. */
  /** Candidates re-scored for boosts: fixed for a cursor walk (taken from the cursor), else depth ∪ the page end. */
  private boostWindow(ctx: QueryCtx, r: ResolvedRanking): number {
    return ctx.after?.d ?? Math.max(r.depth, ctx.offset + ctx.limit + 1);
  }

  /** SQL for a sort key: a column, or the squared distance from `near` for `_distance`. */
  private sortExpr(ctx: QueryCtx, field: string): string {
    if (field === DISTANCE) {
      const g = this.resolved.source.geo!;
      return distance2Sql(ctx.near!, `d.${this.layout.sortCols.get(g.lat)!}`, `d.${this.layout.sortCols.get(g.lng)!}`);
    }
    return `d.${this.layout.sortCols.get(field)!}`;
  }

  private sortOrder(ctx: QueryCtx, sort: readonly SortKey[]): string {
    const parts = sort.map((k) => {
      const c = this.sortExpr(ctx, k.field);
      return k.dir === 'desc' ? `${c} DESC` : `${c} IS NULL, ${c}`;
    });
    return [...parts, 'd.rid'].join(', ');
  }

  /** WHERE clause selecting rows strictly after a cursor in `sortOrder` order. */
  private sortCursorSql(ctx: QueryCtx, sort: readonly SortKey[], after: CursorState, params: unknown[]): string {
    const v = after.v ?? [];
    // Lexicographic "after" over (k1, k2, …, rid) with nulls last.
    const ors: string[] = [];
    for (let i = 0; i <= sort.length; i++) {
      const ands: string[] = [];
      const ps: unknown[] = []; // kept only when the term is used
      for (let j = 0; j < i; j++) {
        const c = this.sortExpr(ctx, sort[j]!.field);
        if (v[j] === null || v[j] === undefined) ands.push(`${c} IS NULL`);
        else {
          ands.push(`${c} = ?`);
          ps.push(v[j]);
        }
      }
      if (i === sort.length) {
        ands.push(`d.rid > ?`);
        ps.push(after.r);
      } else {
        const k = sort[i]!;
        const c = this.sortExpr(ctx, k.field);
        const x = v[i];
        if (x === null || x === undefined) continue; // nothing sorts after null except equal nulls (handled above)
        if (k.dir === 'desc') {
          ands.push(`(${c} < ? OR ${c} IS NULL)`);
        } else ands.push(`(${c} > ? OR ${c} IS NULL)`);
        ps.push(x);
      }
      ors.push(`(${ands.join(' AND ')})`);
      params.push(...ps);
    }
    return `(${ors.join(' OR ')})`;
  }
}

/**
 * Facet counting in one pass over a set of documents: `fv` extracts every facet field's value (and JSON type) once
 * per document; each facet is then a GROUP BY over `fv`, using json_each only for array-valued fields.
 * `from` is a FROM clause whose rows expose the document as `d`.
 */
function facetSql(fields: readonly string[], from: string): { cte: string; group: (i: number) => string } {
  const cols = fields
    .map((f, i) => `json_extract(d.body, ${jsonPath(f)}) AS v${i}, json_type(d.body, ${jsonPath(f)}) AS t${i}`)
    .join(', ');
  return {
    cte: `fv AS MATERIALIZED (SELECT d.rid AS rid${cols ? `, ${cols}` : ''} FROM ${from})`,
    group: (i) => {
      const val =
        `CASE WHEN fv.t${i} = 'array' THEN (CASE j.type WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' ELSE CAST(j.value AS TEXT) END) ` +
        `WHEN fv.t${i} = 'true' THEN 'true' WHEN fv.t${i} = 'false' THEN 'false' ELSE CAST(fv.v${i} AS TEXT) END`;
      return (
        `SELECT 'f${i}' AS k, ${val} AS v, count(*) AS n FROM fv ` +
        `LEFT JOIN json_each(CASE WHEN fv.t${i} = 'array' THEN fv.v${i} END) j ` +
        `WHERE (fv.t${i} = 'array' AND j.type NOT IN ('object', 'array', 'null')) OR fv.t${i} IN ('text', 'integer', 'real', 'true', 'false') ` +
        `GROUP BY 2`
      );
    },
  };
}

interface Grouped {
  /** The groups of this page: best row (first in result order), value, members among the candidates. */
  page: Array<{ row: PlanRow; value: string | null; count: number }>;
  /** Index of the page's first group. */
  start: number;
  /** Groups known (exact when `exhausted`, else a lower bound). */
  total: number;
  more: boolean;
  /** The candidates held every match: groups and counts are exact. */
  exhausted: boolean;
}

/** Groups candidate rows (in result order) by collapse value and picks the requested page of groups. */
function groupRows(
  rows: readonly PlanRow[],
  exhausted: boolean,
  after: CursorState | null,
  offset: number,
  page: number,
  limit: number,
): Grouped {
  const groups: Array<{ row: PlanRow; value: string | null; count: number }> = [];
  const byValue = new Map<string, { count: number }>();
  for (const row of rows) {
    const value = row.g === null || row.g === undefined ? null : String(row.g);
    const g = value === null ? undefined : byValue.get(value);
    if (g) g.count++;
    else {
      const ng = { row, value, count: 1 };
      groups.push(ng);
      if (value !== null) byValue.set(value, ng);
    }
  }
  let start: number;
  if (after) {
    // Resume after the previous page's last group (found by its best hit), else after as many groups.
    const i = groups.findIndex((x) => x.row.cursor.r === after.r);
    start = i >= 0 ? i + 1 : (after.g ?? 0);
  } else if (exhausted) start = (Math.min(page, Math.max(1, Math.ceil(groups.length / limit))) - 1) * limit;
  else start = offset;
  const shown = groups.slice(start, start + limit);
  const more = start + shown.length < groups.length || !exhausted;
  const total = exhausted ? groups.length : Math.max(groups.length, start + shown.length + (more ? 1 : 0));
  return { page: shown, start, total, more, exhausted };
}

/**
 * SQL for the value a document collapses on (as {@link collapseValue}: first value of an array, booleans as
 * 'true' / 'false', numbers as text; null when missing).
 */
function groupExpr(field: string): string {
  const p = jsonPath(field);
  const p0 = `${p.slice(0, -1)}[0]'`;
  const scalar = (path: string) =>
    `CASE json_type(d.body, ${path}) WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' WHEN 'text' THEN json_extract(d.body, ${path}) WHEN 'integer' THEN CAST(json_extract(d.body, ${path}) AS TEXT) WHEN 'real' THEN CAST(json_extract(d.body, ${path}) AS TEXT) END`;
  return `CASE WHEN json_type(d.body, ${p}) = 'array' THEN ${scalar(p0)} ELSE ${scalar(p)} END`;
}

/** Vocabulary terms per refreshTerms() write (≈ 25 key rows each: one bound JSON value of ≈ 0.5 MB). */
const TERMS_PER_CHUNK = 1000;

/** Rows of a term in the delete-key table: [key, deletions, term]. Words of ≤ 5 letters need keys up to 1 deletion. */
function termKeyRows(term: string): Array<[string, number, string]> {
  return [...deleteKeys(term, [...term].length <= 5 ? 1 : 2)].map(([k, d]) => [k, d, term]);
}

/** A JSON string array stored in `_meta`, or [] (missing / malformed). */
function parseList(v: unknown): string[] {
  try {
    const x: unknown = JSON.parse(String(v ?? '[]'));
    return Array.isArray(x) ? x.map(String) : [];
  } catch {
    return [];
  }
}

/** Most SELECTs one compound statement may hold on D1 (its SQLITE_MAX_COMPOUND_SELECT is 5). */
const COMPOUND_MAX = 4;

/** `_meta` key of the stored rank-window boundary for a window of `n` documents. */
const rankFloorKey = (n: number) => `rank_floor:${n}`;

/** Rowid buckets of the density histogram (`_meta` key `density`, ≈ 3 KB of JSON). */
const DENSITY_BUCKETS = 256;

/** The stored density histogram: documents per rowid bucket `[k × step, (k + 1) × step)` as of `at`. */
interface DensityJson {
  at: string;
  lo: number;
  hi: number;
  step: number;
  docs: number;
  b: Array<[number, number]>;
}

interface Density {
  hi: number;
  docs: number;
  /** Documents with rowid ≥ r (r ≤ hi), interpolated within a bucket. */
  above(r: number): number;
}

function parseDensity(raw: unknown): Density | null {
  if (typeof raw !== 'string' || !raw) return null;
  let j: DensityJson;
  try {
    j = JSON.parse(raw) as DensityJson;
  } catch {
    return null;
  }
  if (!Array.isArray(j.b) || !(j.step > 0)) return null;
  const keys = j.b.map((x) => x[0]);
  const suffix = new Array<number>(j.b.length + 1).fill(0); // documents in buckets i..end
  for (let i = j.b.length - 1; i >= 0; i--) suffix[i] = suffix[i + 1]! + j.b[i]![1];
  return {
    hi: j.hi,
    docs: j.docs,
    above(r) {
      const k = Math.floor(r / j.step);
      // first bucket with key ≥ k
      let a = 0;
      let z = keys.length;
      while (a < z) {
        const mid = (a + z) >> 1;
        if (keys[mid]! < k) a = mid + 1;
        else z = mid;
      }
      if (keys[a] !== k) return suffix[a]!;
      const start = Math.max(k * j.step, j.lo);
      const end = Math.min((k + 1) * j.step - 1, j.hi);
      const share = end > start ? (end - r + 1) / (end - start + 1) : 1;
      return suffix[a + 1]! + j.b[a]![1] * Math.min(1, Math.max(0, share));
    },
  };
}

/** `_meta` keys every search reads. */
const META_KEYS = ['version', 'docs', 'facets_at'] as const;

/** Pseudo field name for geohash cell tokens. */
const GEO_FIELD = '_geo';

interface QueryCtx {
  /** Time recency boosts are computed at (pinned across a cursor walk). */
  pinned: number;
  near: NearFilter | null;
  /** Boosts to apply (text queries in relevance order only). */
  ranking: ResolvedRanking | null;
  parsed: ParsedQuery;
  filters: NormalizedFilter[];
  sort: SortKey[];
  facetFields: string[];
  limit: number;
  offset: number;
  after: CursorState | null;
  req: SearchRequest;
  mode: 'and' | 'or';
  /** Facet fields counted under relaxed filters (each without its own field's conditions). */
  disjunctive: string[];
  /** Collapse: the hits statement fetches the first `limit` + 1 candidates (no cursor / offset; grouped in JS). */
  collapse: { field: string } | null;
  /** Rank every match, ignoring `rankWindow` (set when the window could not fill the page). */
  fullRank?: boolean;
}

interface PlanRow {
  id: string;
  body: unknown;
  score: number;
  sort?: Array<number | string | null>;
  cursor: CursorState;
  /** Collapse value (only with `collapse`). */
  g?: unknown;
}

interface WindowResult {
  total: number;
  totalExact: boolean;
  facets: Record<string, Record<string, number>>;
  facetsExact: boolean;
  /** The window held every match. */
  complete: boolean;
  /** Read with `rankFloor`: the window held every match and some lie below the rankWindow floor. */
  belowFloor: boolean;
}

interface WindowPart {
  /** FTS5 MATCH expression (null: no text and no keyword filters). */
  m: string | null;
  hasRange: boolean;
  /** SELECT of the window's rids, and its parameters. */
  windowSql: string;
  wp: unknown[];
  statements: SqlStatement[];
  read: (res: SqlResult[], meta: Map<string, unknown>) => WindowResult;
  /** The search meta from the window's header row (read `withMeta`), or null when there is no window statement. */
  meta: (res: SqlResult[]) => Map<string, unknown> | null;
  /** The window statement exists and carries the search meta. */
  hasHeader: boolean;
}

interface PlanResult {
  rows: PlanRow[];
  hasMore: boolean;
  total: number;
  totalExact: boolean;
  facets: Record<string, Record<string, number>>;
  facetsExact: boolean;
  version: string;
  /** Documents in the index (meta). */
  docs: number;
  needsBroadSort: boolean;
  /** A broad relevance query ranked within `rankWindow` only. */
  rankWindowed?: boolean;
  /** A narrow relevance query with matches below the rank window: re-run ranking every match. */
  fullRankNeeded?: boolean;
}

interface Plan {
  statements: SqlStatement[];
  /** Index of the hits statement (the other statements don't depend on `fullRank`). */
  hitsAt: number;
  read: (res: SqlResult[]) => PlanResult;
}

/** Scores keep 10 significant digits: FTS5 clamps the IDF of very common terms to 1e-6, so scores can be tiny. */
const round = (x: number) => (x === 0 ? 0 : Number(x.toPrecision(10)));

function sumRows(res: SqlResult[]): { rowsRead: number; rowsWritten: number } {
  let rowsRead = 0;
  let rowsWritten = 0;
  for (const r of res) {
    rowsRead += r.rowsRead;
    rowsWritten += r.rowsWritten;
  }
  return { rowsRead, rowsWritten };
}

export type { KeywordFilter };

/** Leading-character ranges for the chunked vocabulary rebuild: everything below '0', digits, each ASCII letter, the rest. */
const TERM_RANGES: [string, string | null][] = (() => {
  const b = ['', '0', ':', ...'abcdefghijklmnopqrstuvwxyz', '{'];
  return b.map((lo, i) => [lo, b[i + 1] ?? null] as [string, string | null]);
})();
