/**
 * Moving a sqlite shard (or splitting one when resharding) while it serves traffic: resumable, bounded-chunk jobs
 * that copy, reconcile and verify a target index against a source index, and prune documents that moved away.
 *
 * Every job walks rowids in order, one page (default 1,000 rows) per round trip, and returns a JSON cursor after a time
 * budget: call again with it (from a loop, a queue message or a cron) until `done`. Memory is one page per side.
 *
 * - **copy** — source pages in rowid order → `target.upsert`, so the target assigns rowids in the source's order and
 *   "most recent" (rank window, empty-query order, estimated totals) means the same on both. Idempotent: a resumed or
 *   repeated page rewrites the same documents (they keep their target rowids).
 * - **reconcile** — forward: source pages compared with the target by id; missing documents and documents whose
 *   stored body differs are written to the target (in source order). Backward: target pages compared with the source;
 *   documents the source no longer has (or that don't belong on the target) are removed. Run it after dual writes are
 *   on, to catch what changed during the copy.
 * - **verify** — the same two passes without writing: counts, every id both ways, bodies compared byte for byte, and
 *   an order-independent digest of (id, body) per side. `ok` when nothing differs and the target's document counter
 *   matches its rows.
 * - **prune** — removes the documents of an index that fail `keep` (after an in-place reshard, the half of each old
 *   shard that moved).
 *
 * See docs/sharding.md for the whole procedure (dual writes, switch, rollback).
 *
 * @module
 */
import { hash53, SearchError, type Doc } from '@edge-search/core';
import type { SqliteIndex, StoredRow } from './sqlite.js';

export type MoveOp = 'copy' | 'reconcile' | 'verify' | 'prune';

/** A source shard and the target it is copied to. */
export interface MovePair<D extends Doc = Doc> {
  source: SqliteIndex<D>;
  target: SqliteIndex<D>;
  /**
   * The source documents that belong on the target (default: all). Resharding N → M (M a multiple of N): target `j`
   * takes `(id) => shardOf(id, M) === j` from source `j mod N`.
   */
  filter?: (id: string) => boolean;
}

export interface MoveTotals {
  /** Source rows that belong on the target, scanned by the forward pass. */
  sourceDocs: number;
  /** Source rows skipped by `filter`. */
  skipped: number;
  /** Target rows scanned by the backward pass (reconcile / verify). */
  targetDocs: number;
  /** Forward: on the source, not on the target. */
  missing: number;
  /** Forward: on both, stored bodies differ. */
  changed: number;
  /** Backward: on the target but not on the source (or not belonging on the target). */
  extra: number;
  /** Documents written to the target (copy, reconcile). */
  written: number;
  /** Documents removed (reconcile: from the target; prune: from the pruned index). */
  removed: number;
  /** verify: digest of the (id, body) pairs of the source rows that belong on the target. */
  sourceDigest?: string;
  /** verify: digest of the target's (id, body) pairs. */
  targetDigest?: string;
  /** Up to 20 ids that differed (missing / changed / extra). */
  samples: string[];
  rowsRead: number;
  rowsWritten: number;
}

/** Resumable state of a move job: JSON-serializable, pass it back to continue. */
export interface MoveCursor {
  op: MoveOp;
  /** `forward` pages the source (or the pruned index), `backward` pages the target. */
  pass: 'forward' | 'backward';
  /** Rowid position within the pass. */
  after: number;
  done: boolean;
  totals: MoveTotals;
  /** verify, when done: nothing differed, digests are equal and the target's counter matches its rows. */
  ok?: boolean;
  /** verify, when done: the target's document counter (`count()`). */
  targetCount?: number;
}

export interface MoveChunkOptions {
  /** Stop starting new pages after this many ms (default 10,000). A page in flight finishes. */
  budgetMs?: number;
  /** Rows per page (default 1,000). */
  pageSize?: number;
  /** At most this many pages in this call (default unlimited, within the budget). */
  maxPages?: number;
  /** Clock (tests). */
  now?: () => number;
}

const MAX_SAMPLES = 20;

/** A fresh cursor for `op`. */
export function moveCursor(op: MoveOp): MoveCursor {
  if (!['copy', 'reconcile', 'verify', 'prune'].includes(op))
    throw new SearchError('invalid_request', `unknown move operation ${String(op)}`);
  return {
    op,
    pass: 'forward',
    after: 0,
    done: false,
    totals: {
      sourceDocs: 0,
      skipped: 0,
      targetDocs: 0,
      missing: 0,
      changed: 0,
      extra: 0,
      written: 0,
      removed: 0,
      ...(op === 'verify' ? { sourceDigest: ZERO, targetDigest: ZERO } : {}),
      samples: [],
      rowsRead: 0,
      rowsWritten: 0,
    },
  };
}

/**
 * Runs one bounded chunk of a copy, reconcile or verify job on a pair and returns the cursor to continue from.
 * `cursor` is a cursor from a previous call, or an operation name to start one.
 */
export async function moveChunk<D extends Doc>(
  pair: MovePair<D>,
  cursor: MoveCursor | Exclude<MoveOp, 'prune'>,
  o: MoveChunkOptions = {},
): Promise<MoveCursor> {
  const c = structuredClone(typeof cursor === 'string' ? moveCursor(cursor) : cursor);
  if (c.op === 'prune') throw new SearchError('invalid_request', 'prune runs on one index: use pruneChunk()');
  if (c.done) return c;
  for (const ix of [pair.source, pair.target])
    if (!ix.copyable())
      throw new SearchError(
        'schema_mismatch',
        `index ${ix.name}: schema.stored leaves out indexed fields, so documents can't be rebuilt from stored bodies`,
      );
  const { pageSize, more } = pacer(o);
  const t = c.totals;
  const belongs = pair.filter ?? (() => true);
  while (!c.done && more()) {
    if (c.pass === 'forward') {
      const page = await pair.source.exportRows(c.after, pageSize);
      t.rowsRead += page.rowsRead;
      const rows = page.rows.filter((r) => {
        const keep = belongs(r.id);
        if (!keep) t.skipped++;
        return keep;
      });
      t.sourceDocs += rows.length;
      if (c.op === 'copy') {
        if (rows.length) {
          const w = await pair.target.upsert(rows.map(parse<D>));
          t.written += w.count;
          t.rowsWritten += w.rowsWritten ?? 0;
          t.rowsRead += w.rowsRead ?? 0;
        }
      } else if (rows.length) {
        const there = await pair.target.getRows(rows.map((r) => r.id));
        t.rowsRead += there.rowsRead;
        const byId = new Map(there.rows.map((r) => [r.id, r.body]));
        const fix: StoredRow[] = [];
        for (const r of rows) {
          if (c.op === 'verify') t.sourceDigest = mix(t.sourceDigest!, r);
          const b = byId.get(r.id);
          if (b === r.body) continue;
          if (b === undefined) t.missing++;
          else t.changed++;
          sample(t, r.id);
          fix.push(r);
        }
        if (c.op === 'reconcile' && fix.length) {
          const w = await pair.target.upsert(fix.map(parse<D>));
          t.written += w.count;
          t.rowsWritten += w.rowsWritten ?? 0;
          t.rowsRead += w.rowsRead ?? 0;
        }
      }
      if (page.next === null) {
        if (c.op === 'copy') c.done = true;
        else {
          c.pass = 'backward';
          c.after = 0;
        }
      } else c.after = page.next;
    } else {
      const page = await pair.target.exportRows(c.after, pageSize);
      t.rowsRead += page.rowsRead;
      t.targetDocs += page.rows.length;
      if (page.rows.length) {
        const there = await pair.source.getRows(page.rows.map((r) => r.id));
        t.rowsRead += there.rowsRead;
        const has = new Set(there.rows.map((r) => r.id));
        const gone: string[] = [];
        for (const r of page.rows) {
          if (c.op === 'verify') t.targetDigest = mix(t.targetDigest!, r);
          if (has.has(r.id) && belongs(r.id)) continue;
          t.extra++;
          sample(t, r.id);
          gone.push(r.id);
        }
        if (c.op === 'reconcile' && gone.length) {
          const w = await pair.target.remove(gone);
          t.removed += w.count;
          t.rowsWritten += w.rowsWritten ?? 0;
          t.rowsRead += w.rowsRead ?? 0;
        }
      }
      if (page.next === null) c.done = true;
      else c.after = page.next;
    }
  }
  if (c.done && c.op === 'verify') {
    c.targetCount = await pair.target.count();
    c.ok =
      t.missing === 0 &&
      t.changed === 0 &&
      t.extra === 0 &&
      t.sourceDigest === t.targetDigest &&
      c.targetCount === t.targetDocs;
  }
  return c;
}

/**
 * Runs one bounded chunk of a prune job: removes the documents of `index` whose id fails `keep`, in rowid order.
 * After an in-place reshard N → M, old shard `i` (now shard `i` of M) keeps `(id) => shardOf(id, M) === i`.
 */
export async function pruneChunk<D extends Doc>(
  index: SqliteIndex<D>,
  keep: (id: string) => boolean,
  cursor: MoveCursor | 'prune' = 'prune',
  o: MoveChunkOptions = {},
): Promise<MoveCursor> {
  const c = structuredClone(typeof cursor === 'string' ? moveCursor(cursor) : cursor);
  if (c.op !== 'prune') throw new SearchError('invalid_request', 'pruneChunk() continues a prune cursor only');
  const { pageSize, more } = pacer(o);
  const t = c.totals;
  while (!c.done && more()) {
    const page = await index.exportRows(c.after, pageSize);
    t.rowsRead += page.rowsRead;
    const gone: string[] = [];
    for (const r of page.rows) {
      if (keep(r.id)) t.sourceDocs++;
      else gone.push(r.id);
    }
    if (gone.length) {
      const w = await index.remove(gone);
      t.removed += w.count;
      t.rowsWritten += w.rowsWritten ?? 0;
      t.rowsRead += w.rowsRead ?? 0;
    }
    // removing rows never moves the rowids behind them: the position stays valid
    if (page.next === null) c.done = true;
    else c.after = page.next;
  }
  return c;
}

/**
 * Spot check before (or instead of) a full verify: `n` random rows of each side looked up on the other, bodies
 * compared. Cheap (≈ 2n rows read per side); a full `verify` pass is the proof.
 */
export async function sampleCheck<D extends Doc>(
  pair: MovePair<D>,
  n = 100,
  random: () => number = Math.random,
): Promise<{
  checked: number;
  missing: string[];
  changed: string[];
  extra: string[];
  ok: boolean;
  rowsRead: number;
}> {
  const belongs = pair.filter ?? (() => true);
  const out = { checked: 0, missing: [] as string[], changed: [] as string[], extra: [] as string[], rowsRead: 0 };
  const [src, dst] = await Promise.all([pair.source.sampleRows(n, random), pair.target.sampleRows(n, random)]);
  out.rowsRead += src.rowsRead + dst.rowsRead;
  const fromSource = src.rows.filter((r) => belongs(r.id));
  const [onTarget, onSource] = await Promise.all([
    pair.target.getRows(fromSource.map((r) => r.id)),
    pair.source.getRows(dst.rows.map((r) => r.id)),
  ]);
  out.rowsRead += onTarget.rowsRead + onSource.rowsRead;
  const t = new Map(onTarget.rows.map((r) => [r.id, r.body]));
  for (const r of fromSource) {
    const b = t.get(r.id);
    if (b === undefined) out.missing.push(r.id);
    else if (b !== r.body) out.changed.push(r.id);
  }
  const s = new Map(onSource.rows.map((r) => [r.id, r.body]));
  for (const r of dst.rows) {
    const b = s.get(r.id);
    if (b === undefined || !belongs(r.id)) out.extra.push(r.id);
    else if (b !== r.body && !out.changed.includes(r.id)) out.changed.push(r.id);
  }
  out.checked = fromSource.length + dst.rows.length;
  return { ...out, ok: !out.missing.length && !out.changed.length && !out.extra.length };
}

// ---------------------------------------------------------------------------------------------------- helpers ----

function pacer(o: MoveChunkOptions): { pageSize: number; more: () => boolean } {
  const now = o.now ?? Date.now;
  const start = now();
  const budget = Math.max(0, o.budgetMs ?? 10_000);
  const pageSize = Math.max(1, Math.min(5000, Math.floor(o.pageSize ?? 1000)));
  const maxPages = Math.max(1, o.maxPages ?? Infinity);
  let pages = 0;
  const more = () => {
    if (pages >= maxPages) return false;
    if (pages > 0 && now() - start >= budget) return false; // the first page always runs: every call progresses
    pages++;
    return true;
  };
  return { pageSize, more };
}

const parse = <D>(r: StoredRow): D => JSON.parse(r.body) as D;

function sample(t: MoveTotals, id: string) {
  if (t.samples.length < MAX_SAMPLES) t.samples.push(id);
}

/** Order-independent digest: XOR of a 53-bit hash of each (id, body), as two 32-bit hex lanes. */
const ZERO = '00000000:00000000';
function mix(digest: string, r: StoredRow): string {
  const h = hash53(`${r.id}\u0000${r.body}`);
  const [hi, lo] = digest.split(':').map((x) => parseInt(x, 16)) as [number, number];
  const nhi = (hi ^ Math.floor(h / 4294967296)) >>> 0;
  const nlo = (lo ^ (h >>> 0)) >>> 0;
  return `${nhi.toString(16).padStart(8, '0')}:${nlo.toString(16).padStart(8, '0')}`;
}
