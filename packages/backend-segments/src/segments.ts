/**
 * Backend `segments`: immutable index segments in object storage (R2), queried from a Worker with ranged reads.
 *
 * Reads go through a per-query {@link PageReader} (bounded memory); writes add a new segment plus tombstones for
 * replaced / removed ids and swap the manifest pointer atomically; {@link SegmentsIndex.compact} merges segments
 * (tiered, adjacent only); {@link SegmentsIndex.gc} deletes objects no live manifest references. Bulk builds run
 * offline (`es-segments build`, see `@edge-search/segments/node`).
 *
 * @module
 */
import {
  annotate,
  boundedDistance,
  FIRST_LETTER_MIN_LENGTH,
  boostMultiplier,
  checkCollapse,
  checkFacets,
  collapseValue,
  MAX_COLLAPSE_DEPTH,
  checkNear,
  checkSort,
  coverCells,
  decodeCursor,
  disjunctiveFields,
  withoutField,
  distanceKm,
  DEFAULT_FACET_LIMIT,
  docId,
  encodeCursor,
  idf,
  makeMatcher,
  ms,
  normalize,
  normalizeFilters,
  now,
  paging,
  parseQuery,
  project,
  queryKey,
  resolveRanking,
  resolveSchema,
  scaleFacets,
  SearchError,
  surfaceForm,
  textOf,
  topValues,
  typoBudget,
  typoWeight,
  type Doc,
  type ParsedQuery,
  type ResolvedSchema,
  type SearchHit,
  type SearchIndex,
  type SearchRequest,
  type SearchResponse,
  type SearchSchema,
  type WriteResult,
} from '@edge-search/core';
import { ByteWriter } from './bytes.js';
import { pageFirsts, SegmentBuilder } from './builder.js';
import type { Compressor } from './deflate.js';
import type { DictEntry } from './dict.js';
import { runEngine, type Clause, type EngineOptions, type Entry, type SegPlan } from './engine.js';
import { geoTerm, kwTerm, segName, type Manifest, type SegmentMeta } from './format.js';
import { commitManifest, loadManifest, nonce } from './manifest.js';
import { rangeKeys, splitRange } from './trie.js';
import { mergePlan, mergeSegments, type MergeOptions } from './merge.js';
import { PageReader, type PageReaderOptions, type PageStats } from './pages.js';
import { SegmentReader, type TermCursor } from './segment.js';
import type { SegmentStore } from './store.js';

export interface SegmentsIndexOptions<D extends Doc = Doc> {
  store: SegmentStore;
  name: string;
  schema: SearchSchema<D>;
  /** Key prefix of the index in the store (default: the name). */
  prefix?: string;
  /** Page size, per-query page budget, isolate LRU, Cache API (see {@link PageReaderOptions}). */
  pages?: PageReaderOptions;
  /** Matches whose facets are counted exactly (default 1,000; split across segments, ≥ 200 per segment). */
  window?: number;
  /** Matches counted exactly for `total` (default 10,000; split across segments, ≥ 1,000 per segment). */
  countLimit?: number;
  /** Sorted queries without a zone-map bound scan at most this many matches (default 20,000; split across segments). */
  sortScanLimit?: number;
  /** Rank only the newest N documents (0 = all; bounds latency on huge corpora; like sqlite's rankWindow). */
  rankWindow?: number;
  /** How long a loaded manifest is reused before checking the pointer again (default 2,000 ms). */
  manifestTtlMs?: number;
  /** Max documents per upsert call (default 10,000; bulk loads use the offline builder). */
  maxWriteDocs?: number;
  /** Prefix completions per query word (default 50, the most frequent first). */
  maxPrefixExpansions?: number;
  /** Shortest last word that is prefix-completed (default 3, as sqlite); shorter ones match whole words only. */
  minPrefixLength?: number;
  compress?: Compressor;
}

/** Resume point: score, sort values, stamp of the last hit; `f` partial-match mode, `t`/`d` boost pinning. */
type CursorState = {
  s: number;
  v: Array<number | string | null> | null;
  st: number;
  f?: 1;
  t?: number;
  d?: number;
  /** Collapse: groups shown so far. */
  g?: number;
};

const MAX_DEPTH = 10_000;
type NormalizedFilters = ReturnType<typeof normalizeFilters>;
type RangeF = Extract<ReturnType<typeof normalizeFilters>[number], { op: 'range' }>;
const PREFIX_WEIGHT = 0.8;
const SYNONYM_WEIGHT = 0.8;
const MAX_TYPO_CANDIDATES = 8;

export class SegmentsIndex<D extends Doc = Doc> implements SearchIndex<D> {
  readonly backend = 'segments' as const;
  readonly name: string;
  readonly schema: SearchSchema<D>;
  readonly resolved: ResolvedSchema<D>;
  readonly prefix: string;
  readonly store: SegmentStore;
  version = '0';
  /** Page statistics of the last search (R2 reads, bytes, cache hits, peak memory). */
  lastStats: PageStats | null = null;
  private cached: { m: Manifest; etag: string | null; at: number } | null = null;

  constructor(private readonly o: SegmentsIndexOptions<D>) {
    this.name = o.name;
    this.schema = o.schema;
    this.resolved = resolveSchema(o.schema);
    this.prefix = o.prefix ?? o.name;
    this.store = o.store;
  }

  /** The current manifest (cached for `manifestTtlMs`). */
  async manifest(fresh = false): Promise<Manifest> {
    const ttl = this.o.manifestTtlMs ?? 2000;
    if (!fresh && this.cached && Date.now() - this.cached.at < ttl) return this.cached.m;
    const l = await loadManifest(this.store, this.prefix, this.name, this.resolved.fingerprint);
    this.cached = { m: l.manifest, etag: l.etag, at: Date.now() };
    this.version = String(l.manifest.generation);
    return l.manifest;
  }

  private reader(m: Manifest, o: PageReaderOptions = {}): { pages: PageReader; segs: SegmentReader[] } {
    const sizes = new Map<string, number>();
    const segs: SegmentReader[] = [];
    const pages = new PageReader(this.store, (k) => sizes.get(k) ?? 0, { ...this.o.pages, ...o });
    for (const meta of m.segments) {
      const r = new SegmentReader(meta, this.prefix, pages);
      for (const [obj, size] of Object.entries(meta.sizes)) sizes.set(r.key(obj), size);
      if (meta.deletes) sizes.set(r.key(meta.deletes.key), meta.deletes.count * 4);
      segs.push(r);
    }
    return { pages, segs };
  }

  async count(): Promise<number> {
    return (await this.manifest()).docs;
  }

  async get(ids: readonly string[]): Promise<D[]> {
    const m = await this.manifest();
    const { segs } = this.reader(m);
    const found = await this.locate(segs, ids.map(String));
    const out: D[] = [];
    const bySeg = new Map<number, number[]>();
    for (const [, [s, i]] of found) {
      let l = bySeg.get(s);
      if (!l) bySeg.set(s, (l = []));
      l.push(i);
    }
    const docs = new Map<string, Doc>();
    await Promise.all(
      [...bySeg].map(async ([s, is]) => {
        for (const [i, d] of await segs[s]!.docs(is)) docs.set(`${s}:${i}`, d);
      }),
    );
    for (const id of ids) {
      const at = found.get(String(id));
      const d = at && docs.get(`${at[0]}:${at[1]}`);
      if (d) out.push(d as D);
    }
    return out;
  }

  /** Live location (segment position, insertion index) of each id: the newest segment holding it, not deleted. */
  private async locate(segs: SegmentReader[], ids: string[]): Promise<Map<string, [number, number]>> {
    const out = new Map<string, [number, number]>();
    let left = [...new Set(ids)];
    for (let s = 0; s < segs.length && left.length; s++) {
      const seg = segs[s]!;
      const hits = await seg.find(left);
      if (!hits.size) continue;
      const entries = [...hits].sort((a, b) => seg.n - 1 - a[1] - (seg.n - 1 - b[1]));
      const locals = entries.map(([, i]) => seg.n - 1 - i);
      const gone = new Uint8Array(locals.length);
      await seg.deletes()?.mark(locals, gone);
      entries.forEach(([id, i], k) => {
        if (!gone[k]) out.set(id, [s, i]);
      });
      // An id found in a newer segment (live or deleted) shadows older copies.
      left = left.filter((id) => !hits.has(id));
    }
    return out;
  }

  // ---- search -------------------------------------------------------------------------------------------------

  async search(req: SearchRequest = {}): Promise<SearchResponse<D>> {
    const t0 = now();
    const s = this.resolved;
    const filters = normalizeFilters(s, req.filters);
    const near = checkNear(s, req.near);
    const sort = checkSort(s, req.sort, near);
    const facetFields = checkFacets(s, req.facets);
    const { limit, page: askedPage } = paging(req);
    const parsed = parseQuery(req.q, s.analyzer, { prefix: req.prefix });
    const key = queryKey(req);
    const after = req.cursor ? decodeCursor<CursorState>(key, req.cursor) : null;
    const pinned = after?.t ?? Date.now();
    const ranking = resolveRanking(s, req, pinned);
    const m = await this.manifest();
    const { pages, segs } = this.reader(m);
    this.lastStats = pages.stats;
    const facetLimit = req.facetLimit ?? DEFAULT_FACET_LIMIT;
    const empty = (): SearchResponse<D> => ({
      hits: [],
      facets: Object.fromEntries(facetFields.map((f) => [f, {}])),
      total: 0,
      totalExact: true,
      facetsExact: true,
      page: 1,
      pages: 1,
      limit,
      cursor: null,
      took: ms(now() - t0),
      version: String(m.generation),
    });
    if (parsed.onlyStopWords || !segs.length) return empty();

    const text = parsed.include.length > 0;
    const rank: EngineOptions['rank'] = sort.length ? 'sort' : text ? 'score' : 'doc';
    const boosted = ranking && text && !sort.length ? ranking : null;
    const offset = after ? 0 : (askedPage - 1) * limit;
    const hasPhrase = parsed.include.some((t) => t.phrase && t.terms.length > 1);
    let k = boosted ? (after?.d ?? Math.max(boosted.depth, offset + limit + 1)) : offset + limit + 1;
    if (hasPhrase || parsed.exclude.some((t) => t.terms.length > 1)) k = Math.min(MAX_DEPTH, k * 3 + 50);
    if (k > MAX_DEPTH) throw new SearchError('invalid_request', `page × limit is capped at ${MAX_DEPTH}; use cursors`);
    // Collapse: group the top `depth` candidates (like sqlite); cursors resume by group.
    const collapse = checkCollapse(s, req);
    if (collapse)
      k = Math.max(
        boosted ? k : 0,
        collapse.depth ?? Math.min(MAX_COLLAPSE_DEPTH, Math.max(200, 5 * ((after?.g ?? offset) + limit + 1))),
      );

    // ---- terms ----
    const extra: string[] = [];
    for (const f of filters) if (f.op !== 'range') for (const v of f.values) extra.push(kwTerm(f.field, v));
    const cells = near ? coverCells(near) : null;
    // Numeric range filters → trie terms (segments built with them) + edge buckets to verify.
    const tries = new Map<RangeF, { terms: string[]; edges: string[] }>();
    for (const f of filters) {
      if (f.op !== 'range') continue;
      const keys = rangeKeys(f);
      if (!keys) continue;
      const t = splitRange(f.field, keys[0], keys[1]);
      tries.set(f, t);
      extra.push(...t.terms);
    }
    if (cells) for (const c of cells) extra.push(geoTerm(c));
    const exp = await this.expand(segs, parsed, req.fuzzy !== false, extra);
    const N = Math.max(1, m.docs);
    const plans = (mode: 'and' | 'or', fs: NormalizedFilters = filters): SegPlan[] => {
      let docsBefore = 0;
      return segs.map((seg, o) => {
        const cur = (t: string, w: number, isText: boolean): TermCursor | null => {
          const e = exp.entries.get(seg)?.get(t);
          if (!e) return null;
          return seg.cursor(e, isText ? idf(N, exp.df.get(t) ?? e.df) * w : 0, s.weights, isText);
        };
        const textClauses: Clause[] = exp.clauses.map((c) => ({
          parts: c.terms.map(([t, w]) => cur(t, w, true)).filter((x): x is TermCursor => !!x),
          qt: c.qt,
          scoring: true,
        }));
        const required: Clause[] = [];
        const exclude: Clause[] = [];
        for (const f of fs) {
          if (f.op === 'range') continue;
          const parts = (vals: string[]) =>
            vals.map((v) => cur(kwTerm(f.field, v), 0, false)).filter((x): x is TermCursor => !!x);
          if (f.op === 'all') for (const v of f.values) required.push({ parts: parts([v]), qt: -1, scoring: false });
          else if (f.op === 'any') required.push({ parts: parts(f.values), qt: -1, scoring: false });
          else exclude.push({ parts: parts(f.values), qt: -1, scoring: false });
        }
        if (near) {
          if (cells)
            required.push({
              parts: cells.map((c) => cur(geoTerm(c), 0, false)).filter((x): x is TermCursor => !!x),
              qt: -1,
              scoring: false,
            });
        }
        const rowRanges: RangeF[] = [];
        const edges: SegPlan['edges'] = [];
        for (const f of fs) {
          if (f.op !== 'range') continue;
          const t = tries.get(f);
          if (!t || !seg.meta.trie) {
            rowRanges.push(f);
            continue;
          }
          const parts = t.terms.map((x) => cur(x, 0, false)).filter((x): x is TermCursor => !!x);
          const clause: Clause = { parts, qt: -1, scoring: false };
          required.push(clause);
          edges.push({ r: f, clause, parts: t.edges.map((x) => cur(x, 0, false)).filter((x): x is TermCursor => !!x) });
        }
        const phraseNot: TermCursor[][] = [];
        for (const t of parsed.exclude) {
          if (t.terms.length === 1) {
            const c = cur(t.terms[0]!, 0, false);
            if (c) exclude.push({ parts: [c], qt: -1, scoring: false });
          } else {
            const g = t.terms.map((x) => cur(x, 0, false));
            if (g.every((x) => x)) phraseNot.push(g as TermCursor[]);
          }
        }
        // cursor resume for doc order
        let jump = 0;
        if (after && rank === 'doc' && exp.afterPos && !collapse) {
          if (o < exp.afterPos.o) jump = seg.n;
          else if (o === exp.afterPos.o) jump = Math.floor(exp.afterPos.d) + 1;
        }
        const rw = this.o.rankWindow ?? 0;
        const until = rw > 0 && text ? Math.max(-1, rw - docsBefore - 1) : seg.n;
        docsBefore += seg.n;
        return {
          seg,
          order: o,
          required: mode === 'and' ? [...required, ...textClauses] : required,
          optional: mode === 'or' ? textClauses : [],
          exclude,
          phraseNot,
          deletes: seg.deletes(),
          rowRanges,
          edges,
          jump,
          until,
        };
      });
    };
    // Cursor position from its stamp (stable across merges).
    if (after) exp.afterPos = await this.position(segs, after.st);
    const opts = (mode: 'and' | 'or', fs: NormalizedFilters = filters): EngineOptions => ({
      mode,
      nTerms: parsed.include.length,
      k,
      rank,
      needs: { ranges: fs.filter((f) => f.op === 'range') as never, near, sort, facets: facetFields },
      after:
        after && exp.afterPos && !boosted ? { o: exp.afterPos.o, d: exp.afterPos.d, s: after.s, v: after.v } : null,
      // The limits are totals, split across segments (each segment samples its own newest matches).
      window: Math.max(Math.min(200, this.o.window ?? 1000), Math.ceil((this.o.window ?? 1000) / segs.length)),
      countLimit: Math.max(
        Math.min(1000, this.o.countLimit ?? 10_000),
        Math.ceil(Math.max(this.o.countLimit ?? 10_000, this.o.window ?? 1000) / segs.length),
      ),
      sortScanLimit: Math.max(1000, Math.ceil((this.o.sortScanLimit ?? 20_000) / segs.length)),
      verifyAll: hasPhrase,
    });
    // Readahead per term cursor: a share of the page budget, 1 page … maxGet.
    const cursors = Math.max(
      1,
      segs.length *
        Math.max(
          1,
          exp.clauses.reduce((a, c) => a + c.terms.length, 0),
        ),
    );
    pages.readahead = Math.max(pages.pageSize, Math.min(1 << 20, Math.floor(pages.budget / (3 * cursors))));
    let mode: 'and' | 'or' = after?.f ? 'or' : 'and';
    let run = await runEngine(plans(mode), opts(mode));
    const anyMatch = (r: typeof run) => r.segs.some((x) => x.counted > 0) || r.top.length > 0;
    if (mode === 'and' && parsed.include.length > 1 && !anyMatch(run) && !after) {
      mode = 'or';
      run = await runEngine(plans(mode), opts(mode));
    }

    // ---- totals & facets ----
    const summarize = async (r: typeof run, fields: string[], isUnfiltered: boolean) => {
      let total = 0;
      let totalExact = true;
      let facetsExact = true;
      const facetMaps = fields.map(() => new Map<string, number>());
      // Segments a rankWindow cut before they were counted are extrapolated from the density of the counted ones.
      let cnt = 0;
      let span = 0;
      r.segs.forEach((r, si) => {
        if (r.counted || r.complete) {
          cnt += r.counted;
          span += r.complete ? segs[si]!.n : r.spanEnd + 1;
        }
      });
      r.segs.forEach((r, si) => {
        const seg = segs[si]!;
        let est: number;
        if (!r.counted && !r.complete && span > 0) {
          totalExact = false;
          facetsExact = false;
          est = Math.round((cnt / span) * (seg.n - seg.meta.deleted));
        } else if (r.complete) est = r.counted;
        else {
          totalExact = false;
          const live = seg.n - seg.meta.deleted;
          est = Math.max(r.counted, Math.round((r.counted * live) / Math.max(1, r.spanEnd + 1)));
        }
        total += est;
        const facetComplete = r.complete && r.facetCounted >= r.counted;
        if (!facetComplete) facetsExact = false;
        const factor = facetComplete || !r.facetCounted ? 1 : est / r.facetCounted;
        r.facets.forEach((fm, fi) => {
          for (const [v, c] of fm) facetMaps[fi]!.set(v, (facetMaps[fi]!.get(v) ?? 0) + c * factor);
        });
      });
      let facets: Record<string, Record<string, number>> = {};
      if (isUnfiltered) {
        total = m.docs;
        totalExact = true;
        // Precomputed per-segment value counts (exact when complete and nothing was deleted).
        facetsExact = true;
        for (let fi = 0; fi < fields.length; fi++) {
          const acc = new Map<string, number>();
          for (const seg of segs) {
            const k2 = seg.meta.facets.findIndex((x) => x.field === fields[fi]);
            if (k2 < 0) continue;
            const meta = seg.meta.facets[k2]!;
            if (meta.top < meta.values || seg.meta.deleted) facetsExact = false;
            for (const [v, c] of await seg.facetTop(k2)) acc.set(v, (acc.get(v) ?? 0) + c);
          }
          facets[fields[fi]!] = topValues(acc, facetLimit);
        }
      } else {
        fields.forEach((f, fi) => {
          const rounded = [...facetMaps[fi]!].map(([v, c]): [string, number] => [v, Math.max(1, Math.round(c))]);
          facets[f] = topValues(rounded, facetLimit);
        });
        if (!facetsExact) facets = scaleFacets(facets, 1);
      }
      return { total, totalExact, facets, facetsExact };
    };
    const unfiltered = !text && !parsed.exclude.length && !filters.length && !near;
    const summary = await summarize(run, facetFields, unfiltered);
    const facets = summary.facets;
    let { total, totalExact, facetsExact } = summary;
    // Disjunctive facets: counted under every filter but the one on their own field (one counting pass each).
    for (const f of disjunctiveFields(req, facetFields, filters)) {
      const fs = withoutField(filters, f);
      const o2: EngineOptions = { ...opts(mode, fs), rank: text ? 'score' : 'doc', k: 1, after: null };
      o2.needs = { ...o2.needs, sort: [], facets: [f] };
      const r2 = await runEngine(plans(mode, fs), o2);
      const d = await summarize(r2, [f], !text && !parsed.exclude.length && !fs.length && !near);
      facets[f] = d.facets[f]!;
      if (!d.facetsExact) facetsExact = false;
    }

    // ---- phrase verification ----
    let top = run.top;
    const needVerify = top.some((e) => e.vin || e.vnot);
    let verified = 0;
    let rejected = 0;
    if (needVerify) {
      const out: Entry[] = [];
      const want = boosted ? top.length : offset + limit + 1;
      for (let a = 0; a < top.length && out.length < want; a += 64) {
        const batch = top.slice(a, a + 64);
        const docs = await this.loadDocs(segs, batch);
        for (const e of batch) {
          const d = docs.get(`${e.o}:${e.d}`);
          if (!d) continue;
          const ok =
            (!e.vin || parsed.include.every((t) => !t.phrase || t.terms.length < 2 || this.hasPhrase(d, t.terms))) &&
            (!e.vnot || !parsed.exclude.some((t) => t.terms.length > 1 && this.hasPhrase(d, t.terms)));
          if (ok) {
            out.push(e);
            verified++;
          } else rejected++;
        }
      }
      top = out;
      if (rejected) {
        total = Math.round((total * verified) / Math.max(1, verified + rejected));
        if (verified + rejected < run.top.length || run.top.length >= k) totalExact = false;
        if (!totalExact || rejected) facetsExact = false;
      }
      if (totalExact && rejected) total = verified;
    }

    // ---- boosts: re-score the top `depth` candidates ----
    if (boosted && top.length) {
      const rows = await this.loadRows(segs, top, boosted.fields);
      const rescored = top.map((e) => {
        const r = rows.get(e.o)!;
        const i = segs[e.o]!.iOf(e.d);
        const mult = boostMultiplier(boosted, (f) => {
          const v = r.num(i, f);
          return typeof v === 'number' ? v : null;
        });
        const sc = e.s * mult;
        return { ...e, s: sc === 0 ? 0 : Number(sc.toPrecision(10)) };
      });
      rescored.sort((a, b) => b.s - a.s || a.o - b.o || a.d - b.d);
      top = rescored;
      if (after && exp.afterPos && !collapse) {
        const ap = exp.afterPos;
        top = top.filter((e) => e.s < after.s || (e.s === after.s && (e.o > ap.o || (e.o === ap.o && e.d > ap.d))));
      }
    }

    // ---- page ----
    let slice: Entry[];
    let more: boolean;
    let start: number;
    const groupOf = new Map<Entry, { value: string | null; count: number }>();
    let collapseExact: boolean | undefined;
    const matches = total;
    if (collapse) {
      // Groups in result order; the best hit of each group is its first candidate.
      const exhausted = top.length < k && !run.segs.some((x) => !x.sortExact);
      const values = await this.collapseValues(segs, top, collapse.field);
      const groups: Array<{ e: Entry; value: string | null; count: number }> = [];
      const byValue = new Map<string, { count: number }>();
      for (const e of top) {
        const value = values.get(e) ?? null;
        const g = value === null ? undefined : byValue.get(value);
        if (g) g.count++;
        else {
          const ng = { e, value, count: 1 };
          groups.push(ng);
          if (value !== null) byValue.set(value, ng);
        }
      }
      if (after) {
        const stamps0 = await this.stamps(
          segs,
          groups.map((x) => x.e),
        );
        const i = groups.findIndex((x) => stamps0.get(`${x.e.o}:${x.e.d}`) === after.st);
        start = i >= 0 ? i + 1 : (after.g ?? 0);
      } else if (exhausted) start = (Math.min(askedPage, Math.max(1, Math.ceil(groups.length / limit))) - 1) * limit;
      else start = offset;
      const shown = groups.slice(start, start + limit);
      more = start + shown.length < groups.length || !exhausted;
      if (!exhausted && !shown.length) more = false;
      total = exhausted ? groups.length : Math.max(groups.length, start + shown.length + (more ? 1 : 0));
      totalExact = exhausted && totalExact;
      collapseExact = exhausted;
      slice = shown.map((x) => x.e);
      for (const x of shown) groupOf.set(x.e, { value: x.value, count: x.count });
    } else {
      const pages_ = Math.max(1, Math.ceil(total / limit));
      start = offset;
      if (!after && start >= top.length && top.length) start = Math.max(0, (Math.min(askedPage, pages_) - 1) * limit);
      if (!after && askedPage > pages_) start = (pages_ - 1) * limit;
      if (start > top.length) start = Math.max(0, top.length - (top.length % limit || limit));
      slice = top.slice(start, start + limit);
      more = top.length > start + slice.length;
    }
    const [docs, stamps] = await Promise.all([this.loadDocs(segs, slice), this.stamps(segs, slice)]);
    const matcher = makeMatcher(exp.reached, exp.prefixes);
    const hits: SearchHit<D>[] = slice.map((e) => {
      const doc = docs.get(`${e.o}:${e.d}`) as D | undefined;
      const hit: SearchHit<D> = {
        id: doc ? docId(s, doc) : '',
        score: rank === 'score' ? Math.round(e.s * 1e6) / 1e6 : 0,
      };
      const shown = project(doc, req.fields);
      if (shown) hit.doc = shown;
      if (sort.length) hit.sort = e.v ?? sort.map(() => null);
      if (near && doc) {
        const g = s.source.geo!;
        const la = doc[g.lat];
        const ln = doc[g.lng];
        if (typeof la === 'number' && typeof ln === 'number') {
          const dx = sort.findIndex((x) => x.field === '_distance');
          hit.distanceKm =
            dx >= 0 && typeof e.v?.[dx] === 'number' ? (e.v[dx] as number) : round3(distanceKm(near, la, ln));
        }
      }
      const st = stamps.get(`${e.o}:${e.d}`)!;
      const state: CursorState = {
        s: e.s,
        v: e.v,
        st,
        ...(mode === 'or' ? { f: 1 as const } : {}),
        ...(boosted ? { t: pinned, d: k } : {}),
      };
      const grp = groupOf.get(e);
      if (grp) hit.group = grp;
      if (req.hitCursors) hit.cursor = encodeCursor(key, state);
      Object.assign(hit, annotate(doc, s.textFields, s.analyzer, matcher, req));
      return hit;
    });
    const last = slice.at(-1);
    const lastState = last && {
      s: last.s,
      v: last.v,
      st: stamps.get(`${last.o}:${last.d}`)!,
      ...(mode === 'or' ? { f: 1 as const } : {}),
      ...(boosted ? { t: pinned, d: k } : {}),
      ...(collapse ? { g: start + slice.length } : {}),
    };
    if (collapse) {
      // totals count groups (set above)
    } else if (!totalExact && total < start + slice.length + (more ? 1 : 0))
      total = start + slice.length + (more ? 1 : 0);
    if (!collapse && totalExact && top.length <= k && !more) total = Math.max(total, start + slice.length);
    const res: SearchResponse<D> = {
      hits,
      facets,
      total,
      totalExact,
      facetsExact,
      page: after ? 0 : Math.floor(start / limit) + 1,
      pages: Math.max(1, Math.ceil(total / limit)),
      limit,
      cursor: more && lastState ? encodeCursor(key, lastState) : null,
      took: ms(now() - t0),
      version: String(m.generation),
      ...(collapse ? { collapseExact } : {}),
      meta: {
        ...(collapse ? { matches } : {}),
        gets: pages.stats.gets,
        bytesRead: pages.stats.bytes,
        cacheHits: pages.stats.cacheHits + pages.stats.sharedHits,
        peakBytes: pages.stats.peakHeld + pages.stats.peakDecoded,
        segments: segs.length,
        ranges: run.segs.reduce((a, x) => a + x.ranges, 0),
        skipped: run.segs.reduce((a, x) => a + x.skipped + x.zoneSkipped, 0),
        dropped: run.segs.reduce((a, x) => a + x.dropped, 0),
        ...(mode === 'or' ? { fallback: true } : {}),
        ...(run.segs.some((x) => !x.sortExact) ? { sortExact: false } : {}),
      },
    };
    if (exp.corrections.size) res.suggestion = suggest(parsed, exp.corrections, s);
    return res;
  }

  private hasPhrase(d: Doc, terms: string[]): boolean {
    const want = ' ' + terms.join(' ') + ' ';
    for (const f of this.resolved.textFields)
      if ((' ' + this.resolved.analyzer.terms(textOf(d[f])).join(' ') + ' ').includes(want)) return true;
    return false;
  }

  private async loadDocs(segs: SegmentReader[], es: readonly Entry[]): Promise<Map<string, Doc>> {
    const by = new Map<number, number[]>();
    for (const e of es) {
      let l = by.get(e.o);
      if (!l) by.set(e.o, (l = []));
      l.push(segs[e.o]!.iOf(e.d));
    }
    const out = new Map<string, Doc>();
    await Promise.all(
      [...by].map(async ([o, is]) => {
        const seg = segs[o]!;
        for (const [i, d] of await seg.docs(is)) out.set(`${o}:${seg.iOf(i)}`, d);
      }),
    );
    return out;
  }

  /** The value each entry collapses on: from the facet column when the field is a facet, else the stored document. */
  private async collapseValues(
    segs: SegmentReader[],
    es: readonly Entry[],
    field: string,
  ): Promise<Map<Entry, string | null>> {
    const out = new Map<Entry, string | null>();
    const by = new Map<number, Entry[]>();
    for (const e of es) {
      let l = by.get(e.o);
      if (!l) by.set(e.o, (l = []));
      l.push(e);
    }
    await Promise.all(
      [...by].map(async ([o, list]) => {
        const seg = segs[o]!;
        const k = seg.meta.facets.findIndex((x) => x.field === field);
        if (k < 0) {
          const docs = await seg.docs(list.map((e) => seg.iOf(e.d)));
          for (const e of list) out.set(e, collapseValue(docs.get(seg.iOf(e.d)) ?? {}, field));
          return;
        }
        const is = list.map((e) => seg.iOf(e.d)).sort((a, b) => a - b);
        const rows = await seg.rows(is, [field]);
        const multi = await seg.multiOrds(
          k,
          list.flatMap((e) => {
            const v = rows.facet(seg.iOf(e.d), field);
            return v !== null && typeof v === 'object' ? [v.multi] : [];
          }),
        );
        const ords = new Map<Entry, number | null>();
        for (const e of list) {
          const v = rows.facet(seg.iOf(e.d), field);
          ords.set(e, v === null ? null : typeof v === 'number' ? v : (multi.get(v.multi)?.[0] ?? null));
        }
        const names = await seg.values(
          `fv.${k}`,
          [...ords.values()].filter((x): x is number => x !== null),
        );
        for (const e of list) {
          const ord = ords.get(e);
          out.set(e, ord === null || ord === undefined ? null : (names.get(ord) ?? null));
        }
      }),
    );
    return out;
  }

  private async loadRows(segs: SegmentReader[], es: readonly Entry[], fields: string[]) {
    const by = new Map<number, number[]>();
    for (const e of es) {
      let l = by.get(e.o);
      if (!l) by.set(e.o, (l = []));
      l.push(segs[e.o]!.iOf(e.d));
    }
    const out = new Map<number, Awaited<ReturnType<SegmentReader['rows']>>>();
    await Promise.all(
      [...by].map(async ([o, is]) =>
        out.set(
          o,
          await segs[o]!.rows(
            is.sort((a, b) => a - b),
            fields,
          ),
        ),
      ),
    );
    return out;
  }

  private async stamps(segs: SegmentReader[], es: readonly Entry[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    const dense = es.filter((e) => segs[e.o]!.meta.dense);
    for (const e of dense) out.set(`${e.o}:${e.d}`, segs[e.o]!.meta.stampMin + segs[e.o]!.iOf(e.d));
    const rest = es.filter((e) => !segs[e.o]!.meta.dense);
    if (rest.length) {
      const rows = await this.loadRows(segs, rest, ['_stamp']);
      for (const e of rest) {
        const seg = segs[e.o]!;
        out.set(`${e.o}:${e.d}`, seg.meta.stampMin + rows.get(e.o)!.stamp(seg.iOf(e.d)));
      }
    }
    return out;
  }

  /** Processing position of a stamp: (segment order, local doc), fractional when the stamp itself is gone. */
  private async position(segs: SegmentReader[], st: number): Promise<{ o: number; d: number }> {
    for (let o = 0; o < segs.length; o++) {
      const seg = segs[o]!;
      if (st > seg.meta.stampMax) return { o, d: -0.5 };
      if (st >= seg.meta.stampMin) {
        const i = await seg.indexAtOrBefore(st);
        if (i < 0) continue;
        const exact = (await seg.stamp(i)) === st;
        return { o, d: seg.n - 1 - i - (exact ? 0 : 0.5) };
      }
    }
    return { o: segs.length, d: -0.5 };
  }

  /** Expands query terms into index terms per segment (exact, synonyms, completions, typo corrections). */
  private async expand(segs: SegmentReader[], p: ParsedQuery, fuzzy: boolean, extra: string[]) {
    const s = this.resolved;
    const entries = new Map<SegmentReader, Map<string, DictEntry | null>>();
    for (const seg of segs) entries.set(seg, new Map());
    const df = new Map<string, number>();
    const lookup = async (terms: string[]) => {
      const need = [...new Set(terms)];
      await Promise.all(
        segs.map(async (seg) => {
          const m = entries.get(seg)!;
          await Promise.all(need.filter((t) => !m.has(t)).map(async (t) => m.set(t, await seg.dict.lookup(t))));
        }),
      );
      for (const t of need) {
        let x = 0;
        for (const seg of segs) x += entries.get(seg)!.get(t)?.df ?? 0;
        df.set(t, x);
      }
    };
    // Exact query terms, synonyms, exclusions and keyword filter terms are looked up up front.
    await Promise.all(segs.map((seg) => seg.dict.warm(seg.meta.dict.interior)));
    const firstWave: string[] = [...extra];
    for (const qt of [...p.include, ...p.exclude])
      for (const t of qt.terms) firstWave.push(t, ...s.analyzer.synonyms(t));
    await lookup(firstWave);
    const corrections = new Map<string, string>();
    const prefixes: string[] = [];
    const reached = new Set<string>();
    const clauses: Array<{ qt: number; terms: Array<[string, number]> }> = [];
    const maxPrefix = this.o.maxPrefixExpansions ?? 50;
    for (let qi = 0; qi < p.include.length; qi++) {
      const qt = p.include[qi]!;
      for (let ti = 0; ti < qt.terms.length; ti++) {
        const t = qt.terms[ti]!;
        const out = new Map<string, number>();
        const put = (x: string, w: number) => out.set(x, Math.max(out.get(x) ?? 0, w));
        if (df.get(t)) put(t, 1);
        for (const syn of s.analyzer.synonyms(t)) if (df.get(syn)) put(syn, SYNONYM_WEIGHT);
        let completions = 0;
        if (qt.prefix && ti === qt.terms.length - 1 && t.length >= (this.o.minPrefixLength ?? 3)) {
          prefixes.push(t);
          const agg = new Map<string, number>();
          await Promise.all(
            segs.map(async (seg) => {
              const r = await seg.dict.prefix(t, 4096);
              const m = entries.get(seg)!;
              for (const e of r.entries) {
                m.set(e.term, e);
                agg.set(e.term, (agg.get(e.term) ?? 0) + e.df);
              }
            }),
          );
          const ranked = [...agg].filter(([x]) => x !== t).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
          for (const [x, d] of ranked.slice(0, maxPrefix)) {
            df.set(x, d);
            put(x, PREFIX_WEIGHT);
            completions++;
          }
          // terms not found in a segment's scan are absent there
          for (const seg of segs) {
            const m = entries.get(seg)!;
            for (const [x] of ranked.slice(0, maxPrefix)) if (!m.has(x)) m.set(x, null);
          }
        }
        const budget = fuzzy && !qt.phrase ? typoBudget(t.length) : 0;
        if (budget && !df.get(t) && !completions) {
          // Candidates with the typed first letter; for words of ≥ 5 letters also the groups a first-letter typo
          // lands in (substitution / swap / insertion / deletion of the first letter).
          const cross = t.length >= FIRST_LETTER_MIN_LENGTH;
          const keys: Array<[string, boolean]> = [[t[0]!, false]];
          if (cross) keys.push([t[1]!, false], [t[1]!, true], [t[0]!, true]);
          const agg = new Map<string, number>();
          await Promise.all(
            segs.map(async (seg) => {
              const seen = new Set<string>();
              for (const [letter, second] of keys)
                for (let len = t.length - budget; len <= t.length + budget; len++)
                  for (const [x, d] of await seg.typoGroup(letter, len, second)) {
                    if (seen.has(x)) continue;
                    seen.add(x);
                    agg.set(x, (agg.get(x) ?? 0) + d);
                  }
            }),
          );
          const found: Array<{ term: string; edits: number; df: number; same: boolean }> = [];
          for (const [x, d] of agg) {
            if (x === t) continue;
            const e = boundedDistance(t, x, budget);
            if (e <= budget) found.push({ term: x, edits: e, df: d, same: x[0] === t[0] });
          }
          // A different first letter only when strictly closer than every same-first-letter candidate.
          let sameBest = Infinity;
          for (const c of found) if (c.same && c.edits < sameBest) sameBest = c.edits;
          const cands = found.filter((c) => c.same || (cross && c.edits < sameBest));
          cands.sort(
            (a, b) => a.edits - b.edits || Number(b.same) - Number(a.same) || b.df - a.df || (a.term < b.term ? -1 : 1),
          );
          const chosen = cands.slice(0, MAX_TYPO_CANDIDATES);
          await lookup(chosen.map((c) => c.term));
          for (const c of chosen) if (df.get(c.term)) put(c.term, typoWeight(c.edits));
          if (chosen[0] && df.get(chosen[0].term)) corrections.set(t, chosen[0].term);
        }
        for (const x of out.keys()) reached.add(x);
        clauses.push({ qt: qi, terms: [...out] });
      }
    }
    // Keyword filter terms are looked up by the plan as needed.
    return {
      entries,
      df,
      clauses,
      corrections,
      prefixes,
      reached,
      afterPos: null as { o: number; d: number } | null,
    };
  }

  // ---- writes -------------------------------------------------------------------------------------------------

  async upsert(docs: Iterable<D>): Promise<WriteResult> {
    const byId = new Map<string, D>();
    for (const d of docs) byId.set(docId(this.resolved, d), d);
    if (!byId.size) return { count: 0 };
    const max = this.o.maxWriteDocs ?? 10_000;
    if (byId.size > max)
      throw new SearchError('too_large', `upsert of ${byId.size} documents (max ${max}); build segments offline`);
    let built: { meta: SegmentMeta; stampBase: number } | null = null;
    for (let attempt = 0; attempt < 8; attempt++) {
      const { m, etag } = await this.fresh();
      if (!built) {
        const id = `${segName(m.nextSegment)}-${nonce()}`;
        const b = new SegmentBuilder(this.resolved, this.store, this.prefix, id, {
          stampBase: m.nextStamp,
          compress: this.o.compress,
        });
        for (const d of byId.values()) await b.add(d);
        built = { meta: await b.finish(), stampBase: m.nextStamp };
      }
      const meta: SegmentMeta = {
        ...built.meta,
        stampMin: m.nextStamp,
        stampMax: m.nextStamp + built.meta.docs - 1,
      };
      const next = await this.withDeletes(m, [...byId.keys()]);
      const manifest: Manifest = {
        ...next.manifest,
        generation: m.generation + 1,
        nextStamp: m.nextStamp + meta.docs,
        nextSegment: m.nextSegment + 1,
        docs: next.manifest.docs + meta.docs,
        segments: [meta, ...next.manifest.segments],
        updated: Date.now(),
      };
      if (await this.commit(manifest, etag)) return { count: byId.size };
    }
    throw new SearchError('backend_error', 'upsert: too many concurrent writers (manifest conflicts)');
  }

  async remove(ids: Iterable<string>): Promise<WriteResult> {
    const list = [...new Set([...ids].map(String))];
    if (!list.length) return { count: 0 };
    for (let attempt = 0; attempt < 8; attempt++) {
      const { m, etag } = await this.fresh();
      const next = await this.withDeletes(m, list);
      if (!next.removed) return { count: 0 };
      const manifest: Manifest = { ...next.manifest, generation: m.generation + 1, updated: Date.now() };
      if (await this.commit(manifest, etag)) return { count: next.removed };
    }
    throw new SearchError('backend_error', 'remove: too many concurrent writers (manifest conflicts)');
  }

  private async fresh(): Promise<{ m: Manifest; etag: string | null }> {
    const l = await loadManifest(this.store, this.prefix, this.name, this.resolved.fingerprint);
    return { m: l.manifest, etag: l.etag };
  }

  private async commit(m: Manifest, etag: string | null): Promise<boolean> {
    const r = await commitManifest(this.store, this.prefix, m, etag);
    if (r.ok) {
      this.cached = { m, etag: null, at: Date.now() };
      this.version = String(m.generation);
    }
    return r.ok;
  }

  /** Tombstones every live copy of `ids`; returns the updated manifest (not committed) and how many were live. */
  private async withDeletes(m: Manifest, ids: string[]): Promise<{ manifest: Manifest; removed: number }> {
    const { segs } = this.reader(m, { budget: 32 << 20 });
    const found = await this.locate(segs, ids);
    const bySeg = new Map<number, number[]>();
    for (const [, [s, i]] of found) {
      let l = bySeg.get(s);
      if (!l) bySeg.set(s, (l = []));
      l.push(segs[s]!.n - 1 - i);
    }
    const gen = m.generation + 1;
    const segments = await Promise.all(
      m.segments.map(async (meta, s) => {
        const add = bySeg.get(s);
        if (!add) return meta;
        const old = await segs[s]!.allDeletes();
        const all = [...new Set([...old, ...add])].sort((a, b) => a - b);
        const key = `del.${gen}-${nonce()}`;
        const w = new ByteWriter(all.length * 4);
        for (const x of all) w.u32(x);
        await this.store.put(`${segs[s]!.key(key)}`, w.finish());
        return { ...meta, deleted: all.length, deletes: { key, count: all.length, pages: pageFirsts(all) } };
      }),
    );
    return { manifest: { ...m, segments, docs: m.docs - found.size }, removed: found.size };
  }

  /**
   * Commits segments built offline (oldest first, as returned by {@link SegmentBuilder.finish}): their stamps are
   * shifted after the index's newest document. With `dedupe`, older copies of their ids (in the index or in an
   * earlier segment of the batch) are tombstoned — this reads every new document's id; leave it off for initial loads
   * and inputs with unique ids.
   */
  async attach(metas: readonly SegmentMeta[], o: { dedupe?: boolean } = {}): Promise<Manifest> {
    if (!metas.length) return this.manifest(true);
    for (let k = 1; k < metas.length; k++)
      if (metas[k]!.stampMin <= metas[k - 1]!.stampMax)
        throw new SearchError('invalid_request', 'attach: segments must be oldest first with disjoint stamp ranges');
    if (o.dedupe) {
      let last: Manifest | null = null;
      for (const meta of metas) last = await this.attachOne([meta], true);
      return last!;
    }
    return this.attachOne(metas, false);
  }

  private async attachOne(metas: readonly SegmentMeta[], dedupe: boolean): Promise<Manifest> {
    for (let attempt = 0; attempt < 8; attempt++) {
      const { m, etag } = await this.fresh();
      const shift = m.nextStamp - metas[0]!.stampMin;
      const shifted = metas.map((x) => ({ ...x, stampMin: x.stampMin + shift, stampMax: x.stampMax + shift }));
      let base = m;
      if (dedupe && m.segments.length) {
        const { segs } = this.reader({ ...m, segments: shifted });
        const ids: string[] = [];
        for (const seg of segs)
          for (let a = 0; a < seg.n; a += 1024) {
            const is = Array.from({ length: Math.min(1024, seg.n - a) }, (_, k) => a + k);
            for (const d of (await seg.docs(is)).values()) ids.push(docId(this.resolved, d));
          }
        base = (await this.withDeletes(m, ids)).manifest;
      }
      const added = shifted.reduce((a, x) => a + x.docs - x.deleted, 0);
      const next: Manifest = {
        ...base,
        generation: m.generation + 1,
        nextStamp: shifted[shifted.length - 1]!.stampMax + 1,
        nextSegment: m.nextSegment + metas.length,
        docs: base.docs + added,
        segments: [...shifted].reverse().concat(base.segments),
        updated: Date.now(),
      };
      if (await this.commit(next, etag)) return next;
    }
    throw new SearchError('backend_error', 'attach: too many concurrent writers (manifest conflicts)');
  }

  /**
   * One page of live stored documents in stamp order (oldest first) from stamp `from` on (0 = the start), for
   * resumable scans (exports, backfills). `next` is the `from` of the next page, or null at the end.
   */
  async exportPage(from: number, limit: number): Promise<{ docs: D[]; next: number | null }> {
    const after = from - 1;
    const m = await this.manifest();
    const { segs } = this.reader(m);
    const docs: D[] = [];
    let next: number | null = null;
    for (const seg of [...segs].reverse()) {
      if (seg.meta.stampMax <= after) continue;
      const gone = new Set((await seg.allDeletes()).map((l) => seg.n - 1 - l));
      let i = after < seg.meta.stampMin ? 0 : (await seg.indexAtOrBefore(after)) + 1;
      while (i < seg.n && docs.length < limit) {
        const is: number[] = [];
        for (; i < seg.n && is.length < Math.min(256, limit - docs.length); i++) if (!gone.has(i)) is.push(i);
        if (!is.length) continue;
        const got = await seg.docs(is);
        for (const x of is) docs.push(got.get(x) as D);
        next = (await seg.stamp(is[is.length - 1]!)) + 1;
      }
      if (docs.length >= limit) return { docs, next };
    }
    return { docs, next: null };
  }

  // ---- maintenance --------------------------------------------------------------------------------------------

  /**
   * Runs the merge policy: merges adjacent segments of the same size tier, and rewrites segments with many deletes.
   * Merges larger than `maxDocs` (default 200,000 live documents) are left for the offline CLI and reported in
   * `deferred`. Returns what was merged.
   */
  async compact(o: MergeOptions & { maxDocs?: number } = {}): Promise<{ merged: string[][]; deferred: string[][] }> {
    const merged: string[][] = [];
    const deferred: string[][] = [];
    for (let round = 0; round < 16; round++) {
      const { m } = await this.fresh();
      const plan = mergePlan(m, o).filter((g) => !deferred.some((d) => d.join() === g.join()));
      if (!plan.length) break;
      const group = plan[0]!;
      const live = m.segments.filter((x) => group.includes(x.id)).reduce((a, x) => a + x.docs - x.deleted, 0);
      if (live > (o.maxDocs ?? 200_000)) {
        deferred.push(group);
        continue;
      }
      await mergeSegments(this, group, { compress: this.o.compress });
      merged.push(group);
    }
    return { merged, deferred };
  }

  /**
   * Deletes objects that no recent manifest references: manifests beyond the newest `keep` (default 3) and segment
   * objects they alone used, once older than `graceMs` (default 1 hour — readers holding an old manifest finish first).
   */
  async gc(o: { keep?: number; graceMs?: number } = {}): Promise<{ deleted: number }> {
    const keep = o.keep ?? 3;
    const grace = o.graceMs ?? 3_600_000;
    const cutoff = Date.now() - grace;
    const manifests: Array<{ key: string; uploaded: number }> = [];
    for await (const x of this.store.list(`${this.prefix}/manifest/`)) manifests.push(x);
    manifests.sort((a, b) => (a.key < b.key ? 1 : -1));
    const live = await loadManifest(this.store, this.prefix, this.name, this.resolved.fingerprint);
    const kept = manifests.filter((x, i) => i < keep || x.key === live.key || x.uploaded >= cutoff);
    const referenced = new Set<string>();
    for (const x of kept) {
      const obj = await this.store.getSmall(x.key, 16 << 20);
      if (!obj) continue;
      const mm = JSON.parse(new TextDecoder().decode(obj.bytes)) as Manifest;
      for (const seg of mm.segments) {
        for (const name of Object.keys(seg.sizes)) referenced.add(`${this.prefix}/seg/${seg.id}/${name}`);
        if (seg.deletes) referenced.add(`${this.prefix}/seg/${seg.id}/${seg.deletes.key}`);
      }
    }
    const doomed: string[] = manifests.filter((x) => !kept.includes(x)).map((x) => x.key);
    for await (const x of this.store.list(`${this.prefix}/seg/`))
      if (!referenced.has(x.key) && x.uploaded < cutoff) doomed.push(x.key);
    if (doomed.length) await this.store.delete(doomed);
    return { deleted: doomed.length };
  }
}

const round3 = (x: number) => Math.round(x * 1000) / 1000;
/** "Did you mean": the typed words with corrected terms swapped in. */
function suggest(p: ParsedQuery, corrections: ReadonlyMap<string, string>, s: ResolvedSchema): string {
  return p.include
    .map((t) => t.raw)
    .map((w) => {
      const terms = s.analyzer.terms(w.replace(/"/g, ''));
      return terms.some((t) => corrections.has(t))
        ? terms.map((t) => (corrections.has(t) ? surfaceForm(normalize(w), corrections.get(t)!) : t)).join(' ')
        : w;
    })
    .join(' ');
}
