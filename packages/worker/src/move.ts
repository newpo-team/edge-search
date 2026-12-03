/**
 * Moving shards of a D1 index while it serves traffic (index config `move`, docs/sharding.md):
 *
 *   GET  /v1/indexes/:name/move                        mode, pairs (source → target shard) and their counts
 *   POST /v1/indexes/:name/move/copy      {cursor?, pair?, budgetMs?, pageSize?, queue?}   copy in rowid order
 *   POST /v1/indexes/:name/move/reconcile {…same}       write what changed / remove what went, both directions
 *   POST /v1/indexes/:name/move/verify    {…same}       read-only: ids both ways, bodies, digests, counters
 *   POST /v1/indexes/:name/move/prune     {…same}       in-place reshard: remove what moved off an old shard
 *   POST /v1/indexes/:name/move/sample    {n?}          spot check: n random rows per side and pair
 *   POST /v1/indexes/:name/move/compare   {requests, topN?}  the same searches on the old and new layout
 *
 * A job call runs for at most `budgetMs` (default 10 s) and returns `cursor` until `done`: call again with it, or
 * pass `queue: true` to let the queue consumer continue it chunk by chunk (the final report is logged and, with a
 * bucket, written to `moves/<index>/<op>-<time>.json`). No call ever holds more than one page per side in memory.
 *
 * @module
 */
import { compareSearches, SearchError, type SearchRequest } from '@edge-search/core';
import { moveChunk, pruneChunk, sampleCheck, type MoveCursor, type MoveOp, type MoveTotals } from '@edge-search/sqlite';
import type { OpenedIndex } from './open.js';

export interface MoveJobCursor {
  op: MoveOp;
  /** Index into the job's items (pairs, or shards to prune). */
  item: number;
  /** Only this item (`pair` option), or every item in turn. */
  only: number | null;
  job: MoveCursor | null;
  /** Finished items. */
  results: MoveItemResult[];
}

export interface MoveItemResult {
  item: number;
  source?: number;
  target?: number;
  shard?: number;
  totals: MoveTotals;
  ok?: boolean;
  targetCount?: number;
}

export interface MoveJobOptions {
  cursor?: MoveJobCursor | null;
  /** Run one pair (or prune one shard) only: its index in `GET /move`'s `pairs` (or `prune`). */
  pair?: number;
  budgetMs?: number;
  pageSize?: number;
}

export interface MoveJobResult {
  op: MoveOp;
  done: boolean;
  /** Pass back as `cursor` to continue; null when done. */
  cursor: MoveJobCursor | null;
  /** The item in progress and its totals so far. */
  current: { item: number; totals: MoveTotals } | null;
  results: MoveItemResult[];
  /** verify, when done: every pair verified. */
  ok?: boolean;
}

const OPS: readonly MoveOp[] = ['copy', 'reconcile', 'verify', 'prune'];

function moveOf(ix: OpenedIndex) {
  if (!ix.move)
    throw new SearchError('invalid_request', `index ${ix.name} has no move configured (index config "move")`);
  return ix.move;
}

/** Runs one bounded chunk of a move job over the configured pairs (or prune shards). */
export async function moveStep(ix: OpenedIndex, op: MoveOp, o: MoveJobOptions = {}): Promise<MoveJobResult> {
  if (!OPS.includes(op)) throw new SearchError('invalid_request', `unknown move operation ${String(op)}`);
  const mv = moveOf(ix);
  const items = op === 'prune' ? mv.prune.length : mv.pairs.length;
  if (!items)
    throw new SearchError('invalid_request', op === 'prune' ? 'nothing to prune in this layout' : 'no shard moves');
  const c: MoveJobCursor = o.cursor
    ? structuredClone(o.cursor)
    : { op, item: o.pair ?? 0, only: o.pair ?? null, job: null, results: [] };
  if (c.op !== op) throw new SearchError('invalid_request', `cursor belongs to ${c.op}, not ${op}`);
  if (!(Number.isInteger(c.item) && c.item >= 0 && c.item < items))
    throw new SearchError('invalid_request', `pair must be 0 … ${items - 1}`);
  const deadline = Date.now() + Math.max(0, o.budgetMs ?? 10_000);
  const chunk = { pageSize: o.pageSize, budgetMs: 0 };
  let done = false;
  for (;;) {
    chunk.budgetMs = Math.max(0, deadline - Date.now());
    let job: MoveCursor;
    let res: MoveItemResult;
    if (op === 'prune') {
      const p = mv.prune[c.item]!;
      job = await pruneChunk(p.index, p.keep, c.job ?? 'prune', chunk);
      res = { item: c.item, shard: p.shard, totals: job.totals };
    } else {
      const p = mv.pairs[c.item]!;
      job = await moveChunk(p.pair, c.job ?? op, chunk);
      res = {
        item: c.item,
        source: p.source,
        target: p.target,
        totals: job.totals,
        ...(job.ok !== undefined ? { ok: job.ok, targetCount: job.targetCount } : {}),
      };
    }
    c.job = job;
    if (!job.done) break;
    c.results.push(res);
    c.job = null;
    if (c.only !== null || c.item + 1 >= items) {
      done = true;
      break;
    }
    c.item++;
    if (Date.now() >= deadline) break;
  }
  return {
    op,
    done,
    cursor: done ? null : c,
    current: c.job ? { item: c.item, totals: c.job.totals } : null,
    results: c.results,
    ...(done && op === 'verify' ? { ok: c.results.every((r) => r.ok) } : {}),
  };
}

/** `GET /move`: the layout, mode and document counters of every pair's two sides. */
export async function moveStatus(ix: OpenedIndex): Promise<Record<string, unknown>> {
  const mv = moveOf(ix);
  return {
    mode: mv.mode,
    readFrom: mv.readFrom,
    shards: { old: mv.oldCount, new: mv.newCount },
    pairs: await Promise.all(
      mv.pairs.map(async (p, i) => ({
        pair: i,
        source: p.source,
        target: p.target,
        filtered: !!p.pair.filter,
        sourceDocs: await p.pair.source.count(),
        targetDocs: await p.pair.target.count(),
      })),
    ),
    prune: await Promise.all(mv.prune.map(async (p, i) => ({ item: i, shard: p.shard, docs: await p.index.count() }))),
  };
}

/** `POST /move/sample`: random rows of each side of every pair, looked up on the other side. */
export async function moveSample(ix: OpenedIndex, n = 100) {
  const mv = moveOf(ix);
  const k = Math.max(1, Math.min(1000, Math.floor(n)));
  const pairs = [];
  for (const [i, p] of mv.pairs.entries())
    pairs.push({ pair: i, source: p.source, target: p.target, ...(await sampleCheck(p.pair, k)) });
  return { ok: pairs.every((p) => p.ok), pairs };
}

/** `POST /move/compare`: the same searches on the old and the new layout. */
export async function moveCompare(ix: OpenedIndex, requests: SearchRequest[], topN?: number) {
  const mv = moveOf(ix);
  if (!Array.isArray(requests) || !requests.length || requests.length > 100)
    throw new SearchError('invalid_request', 'requests: 1 … 100 search requests');
  return compareSearches(mv.old, mv.new, requests, { topN });
}
