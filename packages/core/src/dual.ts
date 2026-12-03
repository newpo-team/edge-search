/**
 * Moving an index online: a dual-write wrapper over two indexes (the current layout and the new one) and a side-by-side
 * comparison of searches on both. The copy / reconcile / verify jobs for sqlite shards live in `@edge-search/sqlite`
 * (`move.ts`); see docs/sharding.md for the procedure.
 *
 * @module
 */
import { SearchError } from './errors.js';
import type { Doc, SearchIndex, SearchRequest, SearchResponse, WriteResult } from './types.js';

/**
 * - `off`: the old index only (the new one is not touched).
 * - `dual`: every write goes to both (the read side first); reads go to `readFrom`.
 * - `new`: the new index only.
 */
export type DualWriteMode = 'off' | 'dual' | 'new';

export interface DualWriteOptions<D extends Doc = Doc> {
  old: SearchIndex<D>;
  new: SearchIndex<D>;
  mode: DualWriteMode;
  /** In `dual` mode, which side answers searches, gets and counts (default `'old'`). */
  readFrom?: 'old' | 'new';
  /**
   * A write that failed on the side not read from: `'throw'` (default — the call fails after the read side was
   * written; upserts and removes are idempotent, so the caller's retry repairs both), or a handler that records the
   * error and lets the call succeed (run a reconcile pass before switching).
   */
  onSecondaryError?: 'throw' | ((error: unknown, op: 'upsert' | 'remove') => void);
}

/** A `SearchIndex` over an old and a new copy of the same documents, for moving an index without downtime. */
export class DualWriteIndex<D extends Doc = Doc> implements SearchIndex<D> {
  readonly old: SearchIndex<D>;
  readonly new: SearchIndex<D>;
  private m: DualWriteMode;
  private from: 'old' | 'new';
  private readonly onSecondaryError: DualWriteOptions<D>['onSecondaryError'];

  constructor(o: DualWriteOptions<D>) {
    this.old = o.old;
    this.new = o.new;
    this.m = checkMode(o.mode);
    this.from = checkSide(o.readFrom ?? 'old');
    this.onSecondaryError = o.onSecondaryError ?? 'throw';
  }

  get mode(): DualWriteMode {
    return this.m;
  }

  /** Switches mode (and, for `dual`, the read side) in place. */
  setMode(mode: DualWriteMode, readFrom: 'old' | 'new' = this.from): void {
    this.m = checkMode(mode);
    this.from = checkSide(readFrom);
  }

  /** The side that answers reads now. */
  get reader(): SearchIndex<D> {
    return this.m === 'new' || (this.m === 'dual' && this.from === 'new') ? this.new : this.old;
  }

  get backend() {
    return this.reader.backend;
  }
  get name() {
    return this.reader.name;
  }
  get schema() {
    return this.reader.schema;
  }
  get version() {
    return this.reader.version;
  }

  /** Sides written, read side first. */
  private writers(): [SearchIndex<D>, SearchIndex<D> | null] {
    if (this.m === 'off') return [this.old, null];
    if (this.m === 'new') return [this.new, null];
    return this.from === 'new' ? [this.new, this.old] : [this.old, this.new];
  }

  private async write<T>(
    op: 'upsert' | 'remove',
    arg: T[],
    fn: (ix: SearchIndex<D>, a: T[]) => Promise<WriteResult>,
  ): Promise<WriteResult> {
    const [first, second] = this.writers();
    const res = await fn(first, arg);
    if (second) {
      try {
        const r2 = await fn(second, arg);
        res.rowsWritten = (res.rowsWritten ?? 0) + (r2.rowsWritten ?? 0);
        res.rowsRead = (res.rowsRead ?? 0) + (r2.rowsRead ?? 0);
      } catch (e) {
        if (this.onSecondaryError === 'throw' || !this.onSecondaryError) throw e;
        this.onSecondaryError(e, op);
      }
    }
    return res;
  }

  upsert(docs: Iterable<D>): Promise<WriteResult> {
    return this.write('upsert', [...docs], (ix, d) => ix.upsert(d));
  }
  remove(ids: Iterable<string>): Promise<WriteResult> {
    return this.write('remove', [...ids].map(String), (ix, d) => ix.remove(d));
  }
  get(ids: readonly string[]): Promise<D[]> {
    return this.reader.get(ids);
  }
  search(req?: SearchRequest): Promise<SearchResponse<D>> {
    return this.reader.search(req);
  }
  count(): Promise<number> {
    return this.reader.count();
  }
}

function checkMode(m: DualWriteMode): DualWriteMode {
  if (m !== 'off' && m !== 'dual' && m !== 'new')
    throw new SearchError('invalid_request', `dual-write mode must be off, dual or new (got ${String(m)})`);
  return m;
}
function checkSide(s: 'old' | 'new'): 'old' | 'new' {
  if (s !== 'old' && s !== 'new')
    throw new SearchError('invalid_request', `readFrom must be old or new (got ${String(s)})`);
  return s;
}

/** One request run on both sides. */
export interface SearchComparison {
  request: SearchRequest;
  old: { total: number; totalExact: boolean; ids: string[]; facets: Record<string, Record<string, number>> };
  new: { total: number; totalExact: boolean; ids: string[]; facets: Record<string, Record<string, number>> };
  sameTotal: boolean;
  /** The first `topN` hit ids are the same, in the same order. */
  sameIds: boolean;
  /** Same ids, ignoring order (ties broken differently on the two sides). */
  sameIdSet: boolean;
  sameFacets: boolean;
  /** Error message of a side that threw. */
  error?: { old?: string; new?: string };
}

/**
 * Runs each request on both indexes (one request at a time, both sides in parallel) and compares totals, the top
 * `topN` ids (default 20) and facet counts. Estimated totals legitimately differ when the copies' rowids differ (a copy
 * has no gaps); compare `totalExact` requests for equality.
 */
export async function compareSearches<D extends Doc>(
  a: Pick<SearchIndex<D>, 'search'>,
  b: Pick<SearchIndex<D>, 'search'>,
  requests: readonly SearchRequest[],
  o: { topN?: number } = {},
): Promise<{ ok: boolean; results: SearchComparison[] }> {
  const topN = Math.max(1, Math.min(1000, o.topN ?? 20));
  const results: SearchComparison[] = [];
  const view = (r: SearchResponse<D> | Error) =>
    r instanceof Error
      ? { total: -1, totalExact: false, ids: [], facets: {} }
      : { total: r.total, totalExact: r.totalExact, ids: r.hits.map((h) => h.id), facets: r.facets };
  for (const request of requests) {
    const req = { ...request, limit: topN, page: 1, cursor: undefined };
    const [ra, rb] = await Promise.all([
      a.search(req).catch((e: unknown) => (e instanceof Error ? e : new Error(String(e)))),
      b.search(req).catch((e: unknown) => (e instanceof Error ? e : new Error(String(e)))),
    ]);
    const x = view(ra);
    const y = view(rb);
    const error =
      ra instanceof Error || rb instanceof Error
        ? {
            ...(ra instanceof Error ? { old: ra.message } : {}),
            ...(rb instanceof Error ? { new: rb.message } : {}),
          }
        : undefined;
    const sameIds = !error && x.ids.join('\u0000') === y.ids.join('\u0000');
    results.push({
      request,
      old: x,
      new: y,
      sameTotal: !error && x.total === y.total,
      sameIds,
      sameIdSet: !error && [...x.ids].sort().join('\u0000') === [...y.ids].sort().join('\u0000'),
      sameFacets: !error && canonical(x.facets) === canonical(y.facets),
      ...(error ? { error } : {}),
    });
  }
  return { ok: results.every((r) => r.sameTotal && r.sameIds && r.sameFacets), results };
}

function canonical(f: Record<string, Record<string, number>>): string {
  return JSON.stringify(
    Object.keys(f)
      .sort()
      .map((k) => [k, Object.entries(f[k]!).sort((p, q) => (p[0] < q[0] ? -1 : p[0] > q[0] ? 1 : 0))]),
  );
}
