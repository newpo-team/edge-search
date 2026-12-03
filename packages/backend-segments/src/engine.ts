/**
 * Query execution over segments, range at a time.
 *
 * Each segment is walked newest first in ranges of documents. The range is the current posting block of the
 * cheapest required clause (the "lead"); everything asynchronous (posting blocks, skip data, rows) is loaded per range,
 * then candidates are intersected, filtered and scored synchronously. Segments run concurrently and share one
 * bounded top-k list, so the k-th best score (θ) found anywhere prunes everywhere:
 *
 * - **block-max pruning**: once counting is done and the top-k list is full, a range (first a superblock of 64
 *   blocks, then a block) whose score upper bound — the sum of every scoring clause's stored block maximum — cannot beat
 *   θ is skipped without reading its postings; candidates whose partial score plus the remaining clauses' bounds
 *   cannot beat θ are dropped before the other clauses' blocks are read (MaxScore);
 * - **zone maps** skip ranges for range filters and, for sorted queries, ranges whose best possible first sort value
 *   cannot enter the top-k;
 * - **doc order**: queries without text and sort stop as soon as the top-k is full.
 *
 * Totals and facets: matches are counted exactly up to `countLimit` per segment and facets over the first `window`
 * matches (newest first); beyond, both are extrapolated from the density of the counted range (flags `totalExact` /
 * `facetsExact`), like the sqlite backend's window.
 *
 * Memory per query is bounded by the page budget, the top-k size, `window` facet values and a few decoded blocks per
 * term — never by the segment or posting-list size.
 *
 * @module
 */
import { compareValues, distanceKm, type NearFilter, type NormalizedFilter, type SortKey } from '@edge-search/core';
import { ZONE } from './format.js';
import { TinyQueue } from './tinyqueue.js';
import type { DeleteCursor, RowView, SegmentReader, TermCursor } from './segment.js';

export interface Clause {
  parts: TermCursor[];
  /** Index of the query term (coverage in OR mode); −1 for filter clauses. */
  qt: number;
  scoring: boolean;
}

export interface SegPlan {
  seg: SegmentReader;
  /** Position in processing order (newest segment = 0): the first tie-breaker after score / sort values. */
  order: number;
  /** Clauses every match must satisfy (AND mode: text clauses too). */
  required: Clause[];
  /** OR mode: text clauses of which at least one must match. */
  optional: Clause[];
  /** A match must contain none of these (each clause: any of its parts). */
  exclude: Clause[];
  /** Phrase exclusions: candidates containing all parts of a group are verified against the stored text. */
  phraseNot: TermCursor[][];
  deletes: DeleteCursor | null;
  /** Range filters checked on every candidate's row (string bounds, or segments without trie terms). */
  rowRanges: RowNeeds['ranges'];
  /** Trie-indexed range filters: candidates in an edge bucket (any part) are checked on their row. */
  edges: Array<{ r: RowNeeds['ranges'][number]; parts: TermCursor[]; clause?: Clause }>;
  /** First local doc a hit may come from (cursor resume in doc order), and the last doc ranked (rankWindow). */
  jump: number;
  until: number;
}

export interface RowNeeds {
  ranges: Array<Extract<NormalizedFilter, { op: 'range' }>>;
  near: NearFilter | null;
  sort: SortKey[];
  facets: string[];
}

export interface Entry {
  o: number;
  d: number;
  s: number;
  v: Array<number | string | null> | null;
  /** Needs phrase verification (include phrases) / contains an excluded phrase's terms. */
  vin: boolean;
  vnot: boolean;
  /** Coverage of query terms (OR mode). */
  cov: number;
}

export interface EngineOptions {
  mode: 'and' | 'or';
  /** Number of query terms (OR-mode coverage). */
  nTerms: number;
  /** Top-k capacity. */
  k: number;
  /** Ranking: 'score' (text), 'sort' (sort keys), 'doc' (insertion order, newest first). */
  rank: 'score' | 'sort' | 'doc';
  needs: RowNeeds;
  /** Cursor: entries must come strictly after this key. */
  after: { o: number; d: number; s: number; v: Array<number | string | null> | null } | null;
  window: number;
  countLimit: number;
  /** Stop the walk after this many matches per segment in sorted mode when no zone bound applies (sortExact false). */
  sortScanLimit: number;
  /** Every candidate must pass phrase verification later. */
  verifyAll: boolean;
}

export interface SegResult {
  counted: number;
  /** Doc range [0, spanEnd] the count covers. */
  spanEnd: number;
  complete: boolean;
  facetCounted: number;
  facets: Array<Map<string, number>>;
  sortExact: boolean;
  /** Ranges examined / skipped by block-max bounds (superblock or block) / skipped by zone maps; candidates dropped by MaxScore. */
  ranges: number;
  skipped: number;
  zoneSkipped: number;
  dropped: number;
}

export interface EngineResult {
  top: Entry[];
  segs: SegResult[];
}

/** Ordering of entries: sort keys (nulls last), then score desc, then processing order (newest first). */
export function makeCompare(rank: EngineOptions['rank'], sort: readonly SortKey[]) {
  return (a: Pick<Entry, 'o' | 'd' | 's' | 'v'>, b: Pick<Entry, 'o' | 'd' | 's' | 'v'>): number => {
    if (rank === 'sort')
      for (let i = 0; i < sort.length; i++) {
        const x = a.v?.[i] ?? null;
        const y = b.v?.[i] ?? null;
        const c = compareValues(x, y);
        if (c) return sort[i]!.dir === 'desc' && x !== null && y !== null ? -c : c;
      }
    if (rank !== 'doc' && a.s !== b.s) return b.s - a.s;
    return a.o - b.o || a.d - b.d;
  };
}

/** Bounded top-k: a heap with the worst kept entry on top (tinyqueue port). */
class TopK {
  private readonly heap: TinyQueue<Entry>;
  constructor(
    readonly k: number,
    readonly cmp: (a: Entry, b: Entry) => number,
  ) {
    this.heap = new TinyQueue<Entry>([], (a, b) => cmp(b, a));
  }
  get full(): boolean {
    return this.heap.length >= this.k;
  }
  worst(): Entry | undefined {
    return this.heap.peek();
  }
  offer(e: Entry): void {
    if (this.heap.length < this.k) this.heap.push(e);
    else if (this.cmp(e, this.heap.peek()!) < 0) this.heap.replaceTop(e);
  }
  /** The kept entries, best first. */
  sorted(): Entry[] {
    return [...this.heap.data].sort(this.cmp);
  }
}

/** A value from a row as a sort / range value; string ordinals resolved through `strs`. */
function rowValue(
  seg: SegmentReader,
  rows: RowView,
  i: number,
  field: string,
  strs: Map<string, Map<number, string>>,
): number | string | null {
  const v = rows.num(i, field);
  if (v === null || typeof v === 'number') return v;
  return strs.get(field)?.get(v.ord - 1) ?? null;
}

async function resolveStrings(
  seg: SegmentReader,
  rows: RowView,
  is: readonly number[],
  fields: readonly string[],
  strs: Map<string, Map<number, string>>,
): Promise<void> {
  for (const f of fields) {
    const k = seg.meta.rows.fields
      .filter((x) => x.kind === 'num' && !x.name.startsWith('_'))
      .findIndex((x) => x.name === f);
    if (k < 0 || !seg.meta.strings.includes(f)) continue;
    let m = strs.get(f);
    if (!m) strs.set(f, (m = new Map()));
    const need: number[] = [];
    for (const i of is) {
      const v = rows.num(i, f);
      if (v !== null && typeof v === 'object' && !m.has(v.ord - 1)) need.push(v.ord - 1);
    }
    if (need.length) for (const [o, s] of await seg.values(`sv.${k}`, need)) m.set(o, s);
  }
}

function inRange(
  v: number | string | null,
  r: { gt?: number | string; gte?: number | string; lt?: number | string; lte?: number | string },
): boolean {
  if (v === null) return false;
  const cmp = (bound: number | string) =>
    typeof v === 'number' && typeof bound === 'number' ? v - bound : compareValues(String(v), String(bound));
  if (r.gt !== undefined && !(cmp(r.gt) > 0)) return false;
  if (r.gte !== undefined && !(cmp(r.gte) >= 0)) return false;
  if (r.lt !== undefined && !(cmp(r.lt) < 0)) return false;
  if (r.lte !== undefined && !(cmp(r.lte) <= 0)) return false;
  return true;
}

/** Could a zone with numeric [min, max] hold a value in the range? (Strings / unknowns: yes.) */
function zoneMayMatch(
  min: number,
  max: number,
  r: { gt?: number | string; gte?: number | string; lt?: number | string; lte?: number | string },
): boolean {
  if (Number.isNaN(min)) return true; // no numbers in the zone: strings or nulls — check rows
  const num = (x: unknown): x is number => typeof x === 'number';
  if (num(r.gt) && !(max > r.gt)) return false;
  if (num(r.gte) && !(max >= r.gte)) return false;
  if (num(r.lt) && !(min < r.lt)) return false;
  if (num(r.lte) && !(min <= r.lte)) return false;
  return true;
}

export async function runEngine(plans: SegPlan[], o: EngineOptions): Promise<EngineResult> {
  const cmp = makeCompare(o.rank, o.needs.sort);
  const top = new TopK(o.k, cmp);
  const segs = await Promise.all(plans.map((p) => runSegment(p, o, top, cmp)));
  return { top: top.sorted(), segs };
}

async function runSegment(
  p: SegPlan,
  o: EngineOptions,
  top: TopK,
  cmp: (a: Entry, b: Entry) => number,
): Promise<SegResult> {
  const seg = p.seg;
  const n = seg.n;
  const needs = o.needs;
  const res: SegResult = {
    counted: 0,
    spanEnd: -1,
    complete: false,
    facetCounted: 0,
    facets: needs.facets.map(() => new Map()),
    sortExact: true,
    ranges: 0,
    skipped: 0,
    zoneSkipped: 0,
    dropped: 0,
  };
  if (!n) {
    res.complete = true;
    return res;
  }
  // AND mode: a required text clause with no postings in this segment → nothing matches here.
  if (p.required.some((c) => !c.parts.length) || (o.mode === 'or' && !p.optional.some((c) => c.parts.length))) {
    res.complete = true;
    return res;
  }
  // A trie range clause much denser than the lead is cheaper to check on the value column than to probe term by term.
  {
    const cost0 = (c: Clause) => c.parts.reduce((a, t) => a + t.df, 0);
    const others0 = p.required.filter((c) => !p.edges.some((e) => e.clause === c));
    const leadCost = Math.min(
      ...others0.map(cost0),
      o.mode === 'or' ? p.optional.reduce((a, c) => a + cost0(c), 0) : Infinity,
    );
    for (const e of [...p.edges]) {
      if (!e.clause || cost0(e.clause) <= 4 * leadCost) continue;
      p.required = p.required.filter((c) => c !== e.clause);
      p.edges = p.edges.filter((x) => x !== e);
      p.rowRanges = [...p.rowRanges, e.r];
    }
  }
  // Skip data of every term in one parallel round trip.
  await Promise.all(
    [...p.required, ...p.optional, ...p.exclude, ...p.edges, ...p.phraseNot.map((g) => ({ parts: g }))].flatMap((c) =>
      c.parts.map((t) => t.init()),
    ),
  );
  const scoring = [...p.required.filter((c) => c.scoring), ...p.optional];
  // Lead: the cheapest required clause, or (OR mode) the union of all optional clauses if cheaper.
  const cost = (c: Clause) => c.parts.reduce((a, t) => a + t.df, 0);
  let lead: Clause | null = null;
  for (const c of p.required) if (!lead || cost(c) < cost(lead)) lead = c;
  const orUnion: Clause | null =
    o.mode === 'or' ? { parts: p.optional.flatMap((c) => c.parts), qt: -2, scoring: true } : null;
  if (orUnion && (!lead || cost(orUnion) <= cost(lead))) lead = orUnion;
  const partClause = new Map<TermCursor, number>();
  scoring.forEach((c, ci) => c.parts.forEach((t) => partClause.set(t, ci)));
  const others = (lead === orUnion ? p.required : [...p.required.filter((c) => c !== lead), ...p.optional]).sort(
    (a, b) => cost(a) - cost(b),
  );
  const rowFields = new Set<string>();
  for (const r of p.rowRanges) rowFields.add(r.field);
  for (const e of p.edges) rowFields.add(e.r.field);
  for (const k of needs.sort) if (k.field !== '_distance') rowFields.add(k.field);
  const needRows = p.rowRanges.length > 0 || !!needs.near || needs.sort.length > 0 || needs.facets.length > 0;
  const strs = new Map<string, Map<number, string>>();
  const zoneRanges = needs.ranges.map((r) => ({ r, z: seg.meta.zones.indexOf(r.field) })).filter((x) => x.z >= 0);
  const sortZone = o.rank === 'sort' && needs.sort[0] ? seg.meta.zones.indexOf(needs.sort[0].field) : -1;
  const facetFieldIdx = needs.facets.map((f) => seg.meta.facets.findIndex((x) => x.field === f));
  let counting = true;
  let sortScanned = 0;

  /** Can a doc in [lo, hi] of this segment with this score bound enter the top-k? */
  const mayEnter = (ub: number, lo: number): boolean => {
    if (!top.full) return true;
    const w = top.worst()!;
    if (ub > w.s) return true;
    if (ub < w.s) return false;
    // equal: wins only if its tie key would be smaller than the worst's
    return p.order < w.o || (p.order === w.o && lo < w.d);
  };

  // Skip data is loaded (init above), so bounds are synchronous.
  const rangeBound = (lo: number, hi: number, leadUb: number): number => {
    let ub = leadUb;
    for (const c of others) if (c.scoring) for (const t of c.parts) ub += t.boundInSync(lo, hi);
    return ub;
  };

  let lo = 0;
  for (;;) {
    if (lo >= n) {
      if (counting) res.complete = true;
      break;
    }
    if (lo > p.until) break;
    if (!counting && lo < p.jump) lo = p.jump;
    if (!counting && o.rank === 'doc' && top.full) {
      const w = top.worst()!;
      if (p.order > w.o || (p.order === w.o && lo > w.d)) break;
    }
    // ---- range ----
    let hi: number;
    let leadUb = 0;
    const pruning = !counting && o.rank === 'score' && top.full;
    if (lead) {
      // Superblock-level skip first (cheap: L0 only).
      if (pruning) {
        let sFirst = Infinity;
        let sLast = Infinity;
        let sUb = 0;
        for (const t of lead.parts) {
          const s = t.superAtSync(lo);
          if (!s) continue;
          sFirst = Math.min(sFirst, Math.max(lo, s.first));
          sLast = Math.min(sLast, s.last);
          sUb += s.ub;
        }
        if (sFirst === Infinity) break;
        if (sFirst <= sLast && !mayEnter(rangeBound(sFirst, sLast, sUb), sFirst)) {
          res.skipped++;
          lo = sLast + 1;
          continue;
        }
      }
      let first = Infinity;
      hi = Infinity;
      const ats: Array<{ t: TermCursor; first: number; last: number; ub: number }> = [];
      for (const t of lead.parts) {
        const at = await t.blockAt(lo);
        if (!at) continue;
        ats.push({ t, first: Math.max(lo, at.first), last: at.last, ub: at.ub });
        first = Math.min(first, Math.max(lo, at.first));
        hi = Math.min(hi, at.last);
      }
      if (first === Infinity) {
        if (counting) res.complete = true;
        break;
      }
      lo = Math.max(lo, first);
      if (lo > p.until) break;
      for (const a of ats) if (a.first <= hi) leadUb += a.ub;
      if (pruning && !mayEnter(rangeBound(lo, hi, leadUb), lo)) {
        res.skipped++;
        lo = hi + 1;
        continue;
      }
    } else hi = Math.min(n - 1, lo + 1023);
    hi = Math.min(hi, n - 1);

    // ---- zone checks (range filters; sorted-mode bound) ----
    if (zoneRanges.length || (sortZone >= 0 && !counting && top.full)) {
      const i0 = seg.iOf(hi);
      const i1 = seg.iOf(lo);
      const z0 = Math.floor(i0 / ZONE);
      const z1 = Math.floor(i1 / ZONE);
      const zs = await seg.zones(z0, z1);
      const w = seg.meta.zones.length * 2;
      let any = false;
      let best: number | null = null;
      for (let z = 0; z <= z1 - z0; z++) {
        let ok = true;
        for (const { r, z: zi } of zoneRanges)
          if (!zoneMayMatch(zs[z * w + zi * 2]!, zs[z * w + zi * 2 + 1]!, r)) ok = false;
        if (!ok) continue;
        any = true;
        if (sortZone >= 0) {
          const desc = needs.sort[0]!.dir === 'desc';
          const zmin = zs[z * w + sortZone * 2]!;
          const zmax = zs[z * w + sortZone * 2 + 1]!;
          const cand = Number.isNaN(zmin) ? null : desc ? zmax : zmin;
          if (Number.isNaN(zmin) && seg.meta.strings.includes(needs.sort[0]!.field))
            best = NaN; // strings: unknown
          else if (cand !== null && (best === null || (desc ? cand > best : cand < best))) best = cand;
        }
      }
      if (!any) {
        res.zoneSkipped++;
        lo = hi + 1;
        continue;
      }
      if (sortZone >= 0 && !counting && top.full && best !== null && !Number.isNaN(best)) {
        const wv = top.worst()!.v?.[0];
        if (typeof wv === 'number') {
          const desc = needs.sort[0]!.dir === 'desc';
          if (desc ? best < wv : best > wv) {
            res.zoneSkipped++;
            lo = hi + 1;
            continue;
          }
        }
      } else if (sortZone >= 0 && !counting && top.full && best === null) {
        // only nulls in range: they sort last — they can enter only if the worst is null too
        const wv = top.worst()!.v?.[0];
        if (wv !== null && wv !== undefined) {
          lo = hi + 1;
          continue;
        }
      }
    }

    res.ranges++;
    // ---- candidates from the lead ----
    let cd: number[];
    let cs: number[];
    let cm: number[];
    if (lead && lead.parts.length === 1) {
      // One lead term: its docs are already sorted and unique.
      const t = lead.parts[0]!;
      const r = await t.docsIn(lo, hi);
      const ci = partClause.get(t);
      const bit = ci === undefined || !lead.scoring ? 0 : 2 ** Math.min(ci, 30);
      cd = r.docs;
      cs = r.scores;
      cm = new Array<number>(cd.length).fill(bit);
    } else if (lead) {
      const map = new Map<number, [number, number]>();
      for (const t of lead.parts) {
        const { docs, scores } = await t.docsIn(lo, hi);
        const ci = partClause.get(t);
        const bit = ci === undefined || !lead.scoring ? 0 : 2 ** Math.min(ci, 30);
        for (let k = 0; k < docs.length; k++) {
          const e = map.get(docs[k]!);
          if (e) {
            e[0] += scores[k]!;
            e[1] |= bit;
          } else map.set(docs[k]!, [scores[k]!, bit]);
        }
      }
      cd = [...map.keys()].sort((a, b) => a - b);
      cs = cd.map((d) => map.get(d)![0]);
      cm = cd.map((d) => map.get(d)![1]);
    } else {
      cd = [];
      for (let d = lo; d <= hi; d++) cd.push(d);
      cs = cd.map(() => 0);
      cm = cd.map(() => 0);
    }
    const leadEnd = hi;

    const keep = (flags: Uint8Array, want: number) => {
      const nd: number[] = [];
      const ns: number[] = [];
      const nm: number[] = [];
      for (let k = 0; k < cd.length; k++)
        if (flags[k] === want) {
          nd.push(cd[k]!);
          ns.push(cs[k]!);
          nm.push(cm[k]!);
        }
      cd = nd;
      cs = ns;
      cm = nm;
    };

    // ---- other clauses ----
    for (const c of others) {
      if (!cd.length) break;
      // MaxScore: drop candidates that cannot reach θ even with every remaining clause's maximum.
      if (pruning && o.mode === 'and' && c.scoring) {
        let rest = 0;
        for (const x of others) if (x.scoring && cost(x) >= cost(c)) for (const t of x.parts) rest += t.max;
        const f = new Uint8Array(cd.length);
        for (let k = 0; k < cd.length; k++) f[k] = mayEnter(cs[k]! + rest, cd[k]!) ? 1 : 0;
        const before = cd.length;
        keep(f, 1);
        res.dropped += before - cd.length;
        if (!cd.length) break;
      }
      const hit = new Uint8Array(cd.length);
      const sc = new Float64Array(cd.length);
      for (const t of c.parts) await t.probe(cd, hit, c.scoring ? sc : null);
      if (c.scoring) {
        const ci = scoring.indexOf(c);
        for (let k = 0; k < cd.length; k++)
          if (hit[k]) {
            cs[k]! += sc[k]!;
            cm[k]! |= 2 ** Math.min(ci, 30);
          }
      }
      if (o.mode === 'and' || !p.optional.includes(c)) keep(hit, 1);
    }
    if (o.mode === 'or' && lead !== orUnion) {
      const f = Uint8Array.from(cm, (m) => (m ? 1 : 0));
      keep(f, 1);
    }
    for (const c of p.exclude) {
      if (!cd.length) break;
      const hit = new Uint8Array(cd.length);
      for (const t of c.parts) await t.probe(cd, hit, null);
      keep(hit, 0);
    }
    if (p.deletes && cd.length) {
      const gone = new Uint8Array(cd.length);
      await p.deletes.mark(cd, gone);
      keep(gone, 0);
    }
    const vnot = new Uint8Array(cd.length);
    for (const g of p.phraseNot) {
      if (!cd.length) break;
      const all = new Uint8Array(cd.length).fill(1);
      for (const t of g) {
        const hit = new Uint8Array(cd.length);
        await t.probe(cd, hit, null);
        for (let k = 0; k < cd.length; k++) if (!hit[k]) all[k] = 0;
      }
      for (let k = 0; k < cd.length; k++) if (all[k]) vnot[k] = 1;
    }

    // ---- rows: range / near filters, sort values, facets ----
    let rows: RowView | null = null;
    const sv: Array<Array<number | string | null> | null> = cd.map(() => null);
    // Candidates in a trie edge bucket: their value may fall outside the range.
    const edgeHit: Uint8Array[] = [];
    for (const e of p.edges) {
      const hit = new Uint8Array(cd.length);
      if (cd.length) for (const t of e.parts) await t.probe(cd, hit, null);
      edgeHit.push(hit);
    }
    if (cd.length && (needRows || p.edges.length)) {
      const wantFacets = res.facetCounted < o.window && needs.facets.length > 0 && counting;
      const allRows = p.rowRanges.length > 0 || !!needs.near || o.rank === 'sort' || wantFacets;
      const someRows = edgeHit.some((h) => h.some((x) => x));
      if (allRows || someRows) {
        const is = (allRows ? cd : cd.filter((_, k) => edgeHit.some((h) => h[k]))).map((d) => seg.iOf(d)).reverse();
        const fields = [...rowFields, ...(needs.near ? ['_lat', '_lng'] : []), ...(wantFacets ? needs.facets : [])];
        rows = await seg.rows(is, fields);
        await resolveStrings(seg, rows, is, [...rowFields], strs);
        const f = new Uint8Array(cd.length).fill(1);
        const dist: number[] = cd.map(() => NaN);
        for (let k = 0; k < cd.length; k++) {
          const i = seg.iOf(cd[k]!);
          for (const r of p.rowRanges) if (!inRange(rowValue(seg, rows, i, r.field, strs), r)) f[k] = 0;
          p.edges.forEach((e, x) => {
            if (edgeHit[x]![k] && !inRange(rowValue(seg, rows!, i, e.r.field, strs), e.r)) f[k] = 0;
          });
          if (needs.near && f[k]) {
            const la = rows.num(i, '_lat');
            const ln = rows.num(i, '_lng');
            if (typeof la !== 'number' || typeof ln !== 'number') f[k] = 0;
            else {
              dist[k] = distanceKm(needs.near, la, ln);
              if (!(dist[k]! <= needs.near.radiusKm)) f[k] = 0;
            }
          }
          if (f[k] && o.rank === 'sort')
            sv[k] = needs.sort.map((s) =>
              s.field === '_distance'
                ? Number.isNaN(dist[k]!)
                  ? null
                  : Math.round(dist[k]! * 1000) / 1000
                : rowValue(seg, rows!, i, s.field, strs),
            );
        }
        const nd: number[] = [];
        const ns: number[] = [];
        const nm: number[] = [];
        const nsv: typeof sv = [];
        const nv: number[] = [];
        for (let k = 0; k < cd.length; k++)
          if (f[k]) {
            nd.push(cd[k]!);
            ns.push(cs[k]!);
            nm.push(cm[k]!);
            nsv.push(sv[k]!);
            nv.push(vnot[k]!);
          }
        cd = nd;
        cs = ns;
        cm = nm;
        sv.length = 0;
        sv.push(...nsv);
        vnot.set(nv);
        void nv;
        // facets over the first `window` matches
        if (wantFacets && cd.length) {
          const take = cd.slice(0, Math.max(0, o.window - res.facetCounted));
          for (let fi = 0; fi < needs.facets.length; fi++) {
            const k = facetFieldIdx[fi]!;
            if (k < 0) continue;
            const counts = res.facets[fi]!;
            const multi: number[] = [];
            const ords = new Map<number, number>();
            for (const d of take) {
              const v = rows.facet(seg.iOf(d), needs.facets[fi]!);
              if (v === null) continue;
              if (typeof v === 'number') ords.set(v, (ords.get(v) ?? 0) + 1);
              else multi.push(v.multi);
            }
            if (multi.length) {
              const m = await seg.multiOrds(k, multi);
              for (const off of multi) for (const x of m.get(off) ?? []) ords.set(x, (ords.get(x) ?? 0) + 1);
            }
            const names = await seg.values(`fv.${k}`, [...ords.keys()]);
            for (const [ord, c] of ords) {
              const name = names.get(ord);
              if (name !== undefined) counts.set(name, (counts.get(name) ?? 0) + c);
            }
          }
          res.facetCounted += take.length;
        }
      }
    }

    // ---- count, rank ----
    if (counting) {
      res.counted += cd.length;
      res.spanEnd = leadEnd;
      if (res.counted >= o.countLimit) counting = false;
    }
    for (let k = 0; k < cd.length; k++) {
      let s = cs[k]!;
      let cov = 1;
      if (o.mode === 'or') {
        let bits = 0;
        for (let m = cm[k]!; m; m = Math.floor(m / 2)) bits += m & 1;
        cov = Math.min(1, bits / Math.max(1, o.nTerms));
        s *= cov * cov;
      }
      const e: Entry = {
        o: p.order,
        d: cd[k]!,
        s: o.rank === 'doc' ? 0 : s,
        v: sv[k] ?? null,
        vin: o.verifyAll,
        vnot: !!vnot[k],
        cov,
      };
      if (o.after && cmp(e, { ...o.after, vin: false, vnot: false, cov: 1 }) <= 0) continue;
      top.offer(e);
    }
    if (o.rank === 'sort') {
      sortScanned += cd.length;
      if (!counting && sortScanned >= o.sortScanLimit) {
        res.sortExact = false;
        break;
      }
    }
    lo = leadEnd + 1;
  }
  if (res.spanEnd < 0) res.spanEnd = Math.max(0, Math.min(n - 1, lo - 1));
  return res;
}
