/**
 * Exact Reference Oracle & 7-Gate Anti-Cheating Verifier over the real visajobs corpus.
 *
 * Zero window caps, zero rankWindow truncation, zero sortScanLimit truncation, zero pruning.
 * Uses `@edge-search/core`'s exact analyzer, query parser, BM25, boosts, filters, geo distance,
 * and typo distance functions over 100% of live documents.
 */
import {
  bm25,
  boostMultiplier,
  checkNear,
  checkSort,
  compareValues,
  createAnalyzer,
  DISTANCE,
  distanceKm,
  fuzzyTerms,
  idf,
  matchesFilters,
  normalizeFilters,
  parseQuery,
  pointOf,
  resolveRanking,
  resolveSchema,
  sortValue,
  textOf,
  typoBudget,
  typoWeight,
  valuesOf,
  type Analyzer,
  type Doc,
  type ResolvedSchema,
  type SearchRequest,
  type SearchResponse,
} from '@edge-search/core';
import { CARD_FIELDS, JOBS_SCHEMA, type JobDoc } from './schema.js';
import type { QueryClass, VisaBenchQuery } from './queries.js';

function compareSortDir(a: number | string | null, b: number | string | null, dir: 'asc' | 'desc'): number {
  if (a === b) return 0;
  if (a === null) return 1; // nulls last
  if (b === null) return -1;
  const c = compareValues(a, b);
  return dir === 'desc' ? -c : c;
}

export interface OracleResult {
  total: number;
  /** All matching doc IDs in exact ranked/sorted order (top `topIds.length` up to max(limit, 50)). */
  topIds: string[];
  /** Exact score by doc id for top candidates (used for NDCG graded relevance). */
  topScores: Map<string, number>;
  /** Exact sort tuple comparison helper (for tie-aware sort verification). */
  sortValuesById: Map<string, unknown[]>;
  /** Exact full-corpus facet counts per requested facet field. */
  facets: Record<string, Record<string, number>>;
  /** Exact matching doc-index set (for O(1) filter/false-positive verification). */
  matchIds: Set<string>;
}

/**
 * Exact in-memory inverted index over all live docs.
 * Precomputes exact per-field postings (docIdx -> tf) and sorted vocabulary so exact evaluation
 * of 1,200+ queries over 200k docs finishes in seconds with zero approximations.
 */
export class ExactVisaOracle {
  readonly schema: ResolvedSchema;
  readonly analyzer: Analyzer;
  readonly docs: JobDoc[];
  readonly docById = new Map<string, JobDoc>();
  readonly docIdxById = new Map<string, number>();

  private readonly fieldNames: string[];
  private readonly fieldWeights: number[];
  private readonly fieldLens: Uint16Array[];
  private readonly avgFieldLens: number[];
  /** term -> flat array [docIdx0, packedTfs0, ...] where per-field tf is stored per field map. */
  private readonly postingsByField: Array<Map<string, Int32Array>>;
  /** Combined doc-level postings per term (sorted unique docIdx) for fast exact DF & intersection. */
  private readonly docPostings = new Map<string, Int32Array>();
  private readonly vocabSorted: string[];
  private readonly synonyms: Map<string, string[]>;

  constructor(docs: readonly JobDoc[], schema = JOBS_SCHEMA) {
    this.schema = resolveSchema(schema);
    this.analyzer = createAnalyzer(schema.text);
    this.docs = [...docs];
    this.fieldNames = [...this.schema.textFields];
    this.fieldWeights = [...this.schema.weights];
    const n = this.docs.length;
    const fCount = this.fieldNames.length;
    this.fieldLens = Array.from({ length: fCount }, () => new Uint16Array(n));
    this.avgFieldLens = new Array(fCount).fill(1);
    const rawFieldPostings: Array<Map<string, number[]>> = Array.from({ length: fCount }, () => new Map());
    const rawDocPostings = new Map<string, number[]>();
    const totalLens = new Float64Array(fCount);

    for (let i = 0; i < n; i++) {
      const d = this.docs[i]!;
      this.docById.set(d.id, d);
      this.docIdxById.set(d.id, i);
      const docTerms = new Set<string>();
      for (let f = 0; f < fCount; f++) {
        const txt = textOf(d[this.fieldNames[f]!]);
        if (!txt) continue;
        const terms = this.analyzer.terms(txt);
        const len = Math.min(65535, terms.length);
        this.fieldLens[f]![i] = len;
        totalLens[f]! += len;
        if (!len) continue;
        const counts = new Map<string, number>();
        for (const t of terms) counts.set(t, (counts.get(t) ?? 0) + 1);
        const fm = rawFieldPostings[f]!;
        for (const [t, tf] of counts) {
          docTerms.add(t);
          let arr = fm.get(t);
          if (!arr) {
            arr = [];
            fm.set(t, arr);
          }
          arr.push(i, tf);
        }
      }
      for (const t of docTerms) {
        let arr = rawDocPostings.get(t);
        if (!arr) {
          arr = [];
          rawDocPostings.set(t, arr);
        }
        arr.push(i);
      }
    }

    for (let f = 0; f < fCount; f++) {
      this.avgFieldLens[f] = n > 0 ? Math.max(1, totalLens[f]! / n) : 1;
    }

    this.postingsByField = rawFieldPostings.map((fm) => {
      const out = new Map<string, Int32Array>();
      for (const [t, arr] of fm) out.set(t, Int32Array.from(arr));
      return out;
    });
    for (const [t, arr] of rawDocPostings) this.docPostings.set(t, Int32Array.from(arr));
    this.vocabSorted = [...this.docPostings.keys()].sort();

    // Normalized synonym map (matches @edge-search/core behavior)
    this.synonyms = new Map();
    if (schema.text?.synonyms) {
      for (const [k, vs] of Object.entries(schema.text.synonyms)) {
        const nk = this.analyzer.terms(k)[0];
        if (!nk) continue;
        const expanded = vs.flatMap((v) => this.analyzer.terms(v)).filter((v) => v !== nk);
        if (expanded.length) this.synonyms.set(nk, [...new Set(expanded)]);
      }
    }
  }

  /** Binary search prefix range in sorted vocabulary. */
  private prefixMatches(prefix: string): string[] {
    const v = this.vocabSorted;
    let lo = 0;
    let hi = v.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (v[mid]! < prefix) lo = mid + 1;
      else hi = mid;
    }
    const out: string[] = [];
    for (let i = lo; i < v.length && v[i]!.startsWith(prefix); i++) out.push(v[i]!);
    return out;
  }

  /** Evaluates a SearchRequest with 100% mathematical exactness over all live docs. */
  evaluate(req: SearchRequest, nowMs = Date.now(), topK = 50): OracleResult {
    const n = this.docs.length;
    const filters = normalizeFilters(this.schema, req.filters);
    const near = checkNear(this.schema, req.near);
    const sort = checkSort(this.schema, req.sort, Boolean(near));
    const parsed = parseQuery(req.q, this.analyzer, { prefix: req.prefix });
    const limit = Math.max(topK, req.limit ?? 25);

    if (parsed.onlyStopWords) {
      return {
        total: 0,
        topIds: [],
        topScores: new Map(),
        sortValuesById: new Map(),
        facets: {},
        matchIds: new Set(),
      };
    }

    const fuzzyOn = req.fuzzy !== false;
    const minPrefixLen = 3;

    // Expand each include term into weighted candidate terms: exact + synonyms + prefix + fuzzy fallback
    type TermClause = { candidates: Array<{ term: string; weight: number }> };
    const clauses: TermClause[] = [];

    for (const qt of parsed.include) {
      for (let ti = 0; ti < qt.terms.length; ti++) {
        const term = qt.terms[ti]!;
        const isLastPrefix = qt.prefix && ti === qt.terms.length - 1 && term.length >= minPrefixLen;
        const candMap = new Map<string, number>();

        if (this.docPostings.has(term)) candMap.set(term, 1.0);
        // Synonyms
        const syns = this.synonyms.get(term);
        if (syns) {
          for (const s of syns) {
            if (this.docPostings.has(s) && !candMap.has(s)) candMap.set(s, 0.9);
          }
        }
        // Prefix completion
        if (isLastPrefix) {
          for (const p of this.prefixMatches(term)) {
            if (!candMap.has(p)) candMap.set(p, 0.85);
          }
        }
        // Fuzzy fallback when exact term has 0 matches (or very rare) and fuzzy is enabled
        const maxEdits = typoBudget(term.length);
        if (candMap.size === 0 && fuzzyOn && maxEdits > 0) {
          const fuzz = fuzzyTerms(this.vocabSorted, term, maxEdits);
          for (const [ft, edits] of fuzz) {
            const w = typoWeight(edits);
            const cur = candMap.get(ft) ?? 0;
            if (w > cur) candMap.set(ft, w);
          }
        }
        clauses.push({
          candidates: [...candMap.entries()].map(([t, weight]) => ({ term: t, weight })),
        });
      }
    }

    // Helper to apply exact filters + exact geo radius to a candidate list
    const applyFiltersAndGeo = (cands: number[]): { matched: number[]; distByDoc: Map<number, number> } => {
      const m: number[] = [];
      const dist = new Map<number, number>();
      for (const idx of cands) {
        const doc = this.docs[idx]!;
        if (filters.length && !matchesFilters(doc as Doc, filters)) continue;
        if (near) {
          const pt = pointOf(this.schema, doc);
          if (!pt) continue;
          const d = distanceKm(near, pt[0], pt[1]);
          if (d > near.radiusKm) continue;
          dist.set(idx, d);
        }
        m.push(idx);
      }
      return { matched: m, distByDoc: dist };
    };

    // Exclusions set (shared by AND and OR fallback)
    const excl = new Set<number>();
    if (parsed.exclude.length > 0) {
      for (const eq of parsed.exclude) {
        for (const t of eq.terms) {
          const p = this.docPostings.get(t);
          if (p) for (let i = 0; i < p.length; i++) excl.add(p[i]!);
        }
      }
    }

    // Step 1+2: Candidate doc set (AND across clauses -> filters/geo; OR fallback on multi-clause 0-match)
    let matched: number[];
    let distByDoc: Map<number, number>;

    if (clauses.length === 0) {
      const all =
        excl.size > 0
          ? Array.from({ length: n }, (_, i) => i).filter((i) => !excl.has(i))
          : Array.from({ length: n }, (_, i) => i);
      ({ matched, distByDoc } = applyFiltersAndGeo(all));
    } else {
      const clauseSets: Array<Set<number>> = [];
      for (const cl of clauses) {
        const s = new Set<number>();
        for (const { term } of cl.candidates) {
          const p = this.docPostings.get(term);
          if (p) for (let i = 0; i < p.length; i++) s.add(p[i]!);
        }
        clauseSets.push(s);
      }
      const nonEmpty = clauseSets.filter((s) => s.size > 0);
      if (nonEmpty.length === 0) {
        return {
          total: 0,
          topIds: [],
          topScores: new Map(),
          sortValuesById: new Map(),
          facets: {},
          matchIds: new Set(),
        };
      }
      const andCands: number[] = [];
      if (nonEmpty.length === clauseSets.length) {
        const sortedSets = [...clauseSets].sort((a, b) => a.size - b.size);
        const smallest = sortedSets[0]!;
        for (const docIdx of smallest) {
          if (excl.has(docIdx)) continue;
          let ok = true;
          for (let c = 1; c < sortedSets.length; c++) {
            if (!sortedSets[c]!.has(docIdx)) {
              ok = false;
              break;
            }
          }
          if (ok) andCands.push(docIdx);
        }
      }
      ({ matched, distByDoc } = applyFiltersAndGeo(andCands));

      // OR fallback when multi-clause AND+filters yields 0 matches (exact @edge-search/core contract)
      if (matched.length === 0 && clauses.length > 1) {
        const union = new Set<number>();
        for (const s of nonEmpty) for (const idx of s) if (!excl.has(idx)) union.add(idx);
        ({ matched, distByDoc } = applyFiltersAndGeo([...union]));
      }
    }

    const matchIds = new Set<string>(matched.map((idx) => this.docs[idx]!.id));

    // Step 3: Exact full-corpus facets
    const facets: Record<string, Record<string, number>> = {};
    if (req.facets?.length) {
      for (const field of req.facets) {
        const counts: Record<string, number> = {};
        for (const idx of matched) {
          const vs = valuesOf(this.docs[idx]![field]);
          for (const v of vs) {
            const key = String(v);
            counts[key] = (counts[key] ?? 0) + 1;
          }
        }
        facets[field] = counts;
      }
    }

    // Step 4: Exact scoring or sorting
    const topScores = new Map<string, number>();
    const sortValuesById = new Map<string, unknown[]>();
    let ordered: number[];

    if (sort.length > 0) {
      // Exact global sort
      const keysByDoc = new Map<number, Array<number | string | null>>();
      for (const idx of matched) {
        const d = this.docs[idx]!;
        const vals = sort.map((s) => (s.field === DISTANCE ? (distByDoc.get(idx) ?? Infinity) : sortValue(d[s.field])));
        keysByDoc.set(idx, vals);
      }
      ordered = [...matched].sort((a, b) => {
        const va = keysByDoc.get(a)!;
        const vb = keysByDoc.get(b)!;
        for (let k = 0; k < sort.length; k++) {
          const cmp = compareSortDir(va[k] ?? null, vb[k] ?? null, sort[k]!.dir ?? 'asc');
          if (cmp !== 0) return cmp;
        }
        // Stable tie break by posted desc, then id
        return this.docs[b]!.posted - this.docs[a]!.posted || (this.docs[a]!.id < this.docs[b]!.id ? -1 : 1);
      });
      for (const idx of ordered.slice(0, limit)) {
        sortValuesById.set(this.docs[idx]!.id, keysByDoc.get(idx)!);
      }
    } else if (clauses.length > 0) {
      // Exact BM25 + ranking boosts over 100% of matched docs
      const matchedSet = new Set(matched);
      const scores = new Map<number, number>();
      const fCount = this.fieldNames.length;

      for (const cl of clauses) {
        for (const { term, weight } of cl.candidates) {
          const df = this.docPostings.get(term)?.length ?? 0;
          if (!df) continue;
          const termIdf = idf(n, df);
          for (let f = 0; f < fCount; f++) {
            const arr = this.postingsByField[f]!.get(term);
            if (!arr) continue;
            const fw = this.fieldWeights[f]! * weight;
            const avgL = this.avgFieldLens[f]!;
            const lens = this.fieldLens[f]!;
            for (let i = 0; i < arr.length; i += 2) {
              const docIdx = arr[i]!;
              if (!matchedSet.has(docIdx)) continue;
              const tf = arr[i + 1]!;
              const contrib = fw * bm25(tf, lens[docIdx]!, avgL, termIdf);
              scores.set(docIdx, (scores.get(docIdx) ?? 0) + contrib);
            }
          }
        }
      }

      const ranking = resolveRanking(this.schema, req, nowMs);
      if (ranking) {
        for (const idx of matched) {
          const d = this.docs[idx]!;
          const base = scores.get(idx) ?? 0;
          const mult = boostMultiplier(ranking, (field) => d[field]);
          scores.set(idx, base * mult);
        }
      }

      ordered = [...matched].sort((a, b) => {
        const diff = (scores.get(b) ?? 0) - (scores.get(a) ?? 0);
        if (diff !== 0) return diff;
        return this.docs[b]!.posted - this.docs[a]!.posted || (this.docs[a]!.id < this.docs[b]!.id ? -1 : 1);
      });
      for (const idx of ordered) {
        topScores.set(this.docs[idx]!.id, scores.get(idx) ?? 0);
      }
    } else {
      // Empty browse without explicit sort: newest first
      ordered = [...matched].sort(
        (a, b) => this.docs[b]!.posted - this.docs[a]!.posted || (this.docs[a]!.id < this.docs[b]!.id ? -1 : 1),
      );
    }

    return {
      total: matched.length,
      topIds: ordered.slice(0, limit).map((idx) => this.docs[idx]!.id),
      topScores,
      sortValuesById,
      facets,
      matchIds,
    };
  }
}

export interface GateMetrics {
  queriesAudited: number;
  /** Gate 1+2: Fraction of returned hits that strictly satisfy all active filters & geo radius. */
  filterPrecision: number;
  filterViolations: number;
  /** Gate 2b: Browse exactness (returned hit count matches min(limit, oracle.total)). */
  browseExactMatches: number;
  browseTotal: number;
  /** Gate 3: Sort exactness (fraction of sorted queries whose returned top-K strictly matches exact global sort order). */
  sortExactOrderRate: number;
  sortQueriesAudited: number;
  sortFlaggedExactRate: number;
  /** Gate 4: Facet & total accuracy vs exact full-corpus oracle. */
  totalMape: number;
  totalExactWhenUnder1000Rate: number;
  facetMape: number;
  /** Gate 5: Relevance parity (NDCG@10 & Recall@20 on text queries vs exact BM25+boosts oracle). */
  ndcg10Avg: number;
  recall20Avg: number;
  textQueriesAudited: number;
  /** Gate 6: Payload completeness (all required card fields present on returned hits). */
  payloadCompletenessRate: number;
  /** Zero-hit false-positive rate (queries where oracle=0 must return 0 hits). */
  zeroHitExactRate: number;
  zeroHitAudited: number;
  /** Per-class summary for diagnostics. */
  byClass: Record<
    string,
    {
      count: number;
      filterViolations: number;
      ndcg10Avg?: number;
      recall20Avg?: number;
      sortExactRate?: number;
      totalMape: number;
    }
  >;
}

/** Graded NDCG@k using continuous oracle scores normalized to [0, 3] relevance grades. */
function computeNdcg(
  actualIds: readonly string[],
  oracleTopIds: readonly string[],
  oracleScores: Map<string, number>,
  k = 10,
): number {
  if (oracleTopIds.length === 0) return actualIds.length === 0 ? 1 : 0;
  const maxScore = Math.max(...oracleTopIds.slice(0, k).map((id) => oracleScores.get(id) ?? 0), 1e-9);
  const grade = (id: string) => {
    const s = oracleScores.get(id);
    if (s === undefined) return 0;
    return (s / maxScore) * 3;
  };
  const dcg = (ids: readonly string[]) => {
    let sum = 0;
    for (let i = 0; i < Math.min(k, ids.length); i++) {
      sum += (Math.pow(2, grade(ids[i]!)) - 1) / Math.log2(i + 2);
    }
    return sum;
  };
  const idcg = dcg(oracleTopIds);
  return idcg > 0 ? Math.min(1, dcg(actualIds) / idcg) : 1;
}

/**
 * Audits a set of `(query, response)` pairs against the Exact Reference Oracle.
 */
export function auditAgainstOracle(
  oracle: ExactVisaOracle,
  samples: Array<{ query: VisaBenchQuery; response: SearchResponse<JobDoc> }>,
  nowMs = Date.now(),
): GateMetrics {
  let totalHitsChecked = 0;
  let filterViolations = 0;
  let browseExactMatches = 0;
  let browseTotal = 0;
  let sortQueriesAudited = 0;
  let sortExactOrderCount = 0;
  let sortFlaggedExactCount = 0;
  let totalMapeSum = 0;
  let totalMapeCount = 0;
  let narrowCount = 0;
  let narrowExact = 0;
  let facetMapeSum = 0;
  let facetMapeCount = 0;
  let ndcgSum = 0;
  let recallSum = 0;
  let textCount = 0;
  let payloadComplete = 0;
  let payloadChecked = 0;
  let zeroHitAudited = 0;
  let zeroHitExact = 0;

  const byClassAcc: Record<
    string,
    {
      count: number;
      filterViolations: number;
      ndcgSum: number;
      recallSum: number;
      textCount: number;
      sortOk: number;
      sortCount: number;
      totalMapeSum: number;
      totalMapeCount: number;
    }
  > = {};

  const getCls = (k: QueryClass) =>
    (byClassAcc[k] ??= {
      count: 0,
      filterViolations: 0,
      ndcgSum: 0,
      recallSum: 0,
      textCount: 0,
      sortOk: 0,
      sortCount: 0,
      totalMapeSum: 0,
      totalMapeCount: 0,
    });

  for (const { query, response } of samples) {
    const cls = getCls(query.kind);
    cls.count++;

    const req = query.req;
    const expected = oracle.evaluate(req, nowMs, Math.max(50, req.limit ?? 25));
    const filters = normalizeFilters(oracle.schema, req.filters);
    const near = checkNear(oracle.schema, req.near);
    const sort = checkSort(oracle.schema, req.sort, Boolean(near));
    const actualIds = response.hits.map((h) => String(h.id));

    // Gate 2: Filter & geo exactness on every returned hit + payload completeness
    for (const h of response.hits) {
      totalHitsChecked++;
      const doc = oracle.docById.get(String(h.id));
      if (!doc) {
        filterViolations++;
        cls.filterViolations++;
        continue;
      }
      if (filters.length && !matchesFilters(doc as Doc, filters)) {
        filterViolations++;
        cls.filterViolations++;
      } else if (near) {
        const pt = pointOf(oracle.schema, doc);
        if (!pt || distanceKm(near, pt[0], pt[1]) > near.radiusKm + 0.05) {
          filterViolations++;
          cls.filterViolations++;
        }
      }
      // Payload check (only when doc returned)
      payloadChecked++;
      const returnedDoc = h.doc as Record<string, unknown> | undefined;
      if (returnedDoc && CARD_FIELDS.every((f) => f in returnedDoc && returnedDoc[f] !== undefined)) {
        payloadComplete++;
      }
    }

    // Zero-hit gate
    if (expected.total === 0) {
      zeroHitAudited++;
      if (actualIds.length === 0) zeroHitExact++;
    }

    // Total accuracy gate
    if (expected.total > 0) {
      const err = Math.abs(response.total - expected.total) / expected.total;
      totalMapeSum += err;
      totalMapeCount++;
      cls.totalMapeSum += err;
      cls.totalMapeCount++;
    } else if (response.total > 0) {
      totalMapeSum += 1;
      totalMapeCount++;
      cls.totalMapeSum += 1;
      cls.totalMapeCount++;
    }
    if (expected.total <= 1000) {
      narrowCount++;
      if (response.total === expected.total) narrowExact++;
    }

    // Browse exact hit count
    if (!req.q) {
      browseTotal++;
      const wantHits = Math.min(req.limit ?? 25, expected.total);
      if (actualIds.length === wantHits) browseExactMatches++;
    }

    // Sort exactness gate (tie-aware: compare sort key tuples against oracle top-K)
    if (sort.length > 0 && expected.total > 0) {
      sortQueriesAudited++;
      cls.sortCount++;
      const sortMeta = (response.meta as { sortExact?: boolean } | undefined)?.sortExact;
      if (sortMeta !== false) sortFlaggedExactCount++;

      const wantLen = Math.min(req.limit ?? 25, expected.topIds.length);
      let orderOk = actualIds.length === wantLen;
      if (orderOk) {
        const nearSpec = near;
        const getKeys = (id: string): Array<number | string | null> | null => {
          const d = oracle.docById.get(id);
          if (!d) return null;
          return sort.map((s) => {
            if (s.field === DISTANCE && nearSpec) {
              const pt = pointOf(oracle.schema, d);
              return pt ? distanceKm(nearSpec, pt[0], pt[1]) : Infinity;
            }
            return sortValue(d[s.field]);
          });
        };
        for (let i = 0; i < wantLen; i++) {
          const gotKeys = getKeys(actualIds[i]!);
          const expKeys = expected.sortValuesById.get(expected.topIds[i]!) as Array<number | string | null> | undefined;
          if (!gotKeys || !expKeys) {
            orderOk = false;
            break;
          }
          for (let k = 0; k < sort.length; k++) {
            const a = gotKeys[k] ?? null;
            const b = expKeys[k] ?? null;
            // Allow 0.25 km float tolerance for _distance equirectangular vs haversine
            if (sort[k]!.field === DISTANCE && typeof a === 'number' && typeof b === 'number') {
              if (Math.abs(a - b) > 0.25) {
                orderOk = false;
                break;
              }
            } else if (compareSortDir(a, b, sort[k]!.dir ?? 'asc') !== 0) {
              orderOk = false;
              break;
            }
          }
          if (!orderOk) break;
        }
      }
      if (orderOk) {
        sortExactOrderCount++;
        cls.sortOk++;
      }
    }

    // Facet accuracy gate
    if (req.facets?.length && response.facets && expected.total > 0) {
      for (const f of req.facets) {
        const expMap = expected.facets[f] ?? {};
        const gotMap = response.facets[f] ?? {};
        const topExp = Object.entries(expMap)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 10);
        for (const [val, expCnt] of topExp) {
          if (expCnt <= 0) continue;
          const gotCnt = gotMap[val] ?? 0;
          facetMapeSum += Math.abs(gotCnt - expCnt) / expCnt;
          facetMapeCount++;
        }
      }
    }

    // Text relevance gate (NDCG@10 & Recall@min(20, limit))
    if (req.q && sort.length === 0 && expected.total > 0) {
      textCount++;
      cls.textCount++;
      const kRec = Math.min(20, req.limit ?? 25, expected.topIds.length);
      const nd = computeNdcg(actualIds, expected.topIds, expected.topScores, Math.min(10, req.limit ?? 25));
      const topKExp = new Set(expected.topIds.slice(0, kRec));
      const hitK = actualIds.slice(0, kRec).filter((id) => topKExp.has(id)).length;
      const rec = kRec > 0 ? hitK / kRec : 1;
      ndcgSum += nd;
      recallSum += rec;
      cls.ndcgSum += nd;
      cls.recallSum += rec;
    }
  }

  const byClass: GateMetrics['byClass'] = {};
  for (const [k, v] of Object.entries(byClassAcc)) {
    byClass[k] = {
      count: v.count,
      filterViolations: v.filterViolations,
      ...(v.textCount
        ? { ndcg10Avg: +(v.ndcgSum / v.textCount).toFixed(4), recall20Avg: +(v.recallSum / v.textCount).toFixed(4) }
        : {}),
      ...(v.sortCount ? { sortExactRate: +(v.sortOk / v.sortCount).toFixed(4) } : {}),
      totalMape: v.totalMapeCount ? +(v.totalMapeSum / v.totalMapeCount).toFixed(4) : 0,
    };
  }

  return {
    queriesAudited: samples.length,
    filterPrecision: totalHitsChecked > 0 ? +((totalHitsChecked - filterViolations) / totalHitsChecked).toFixed(5) : 1,
    filterViolations,
    browseExactMatches,
    browseTotal,
    sortExactOrderRate: sortQueriesAudited > 0 ? +(sortExactOrderCount / sortQueriesAudited).toFixed(4) : 1,
    sortQueriesAudited,
    sortFlaggedExactRate: sortQueriesAudited > 0 ? +(sortFlaggedExactCount / sortQueriesAudited).toFixed(4) : 1,
    totalMape: totalMapeCount > 0 ? +(totalMapeSum / totalMapeCount).toFixed(4) : 0,
    totalExactWhenUnder1000Rate: narrowCount > 0 ? +(narrowExact / narrowCount).toFixed(4) : 1,
    facetMape: facetMapeCount > 0 ? +(facetMapeSum / facetMapeCount).toFixed(4) : 0,
    ndcg10Avg: textCount > 0 ? +(ndcgSum / textCount).toFixed(4) : 1,
    recall20Avg: textCount > 0 ? +(recallSum / textCount).toFixed(4) : 1,
    textQueriesAudited: textCount,
    payloadCompletenessRate: payloadChecked > 0 ? +(payloadComplete / payloadChecked).toFixed(5) : 1,
    zeroHitExactRate: zeroHitAudited > 0 ? +(zeroHitExact / zeroHitAudited).toFixed(4) : 1,
    zeroHitAudited,
    byClass,
  };
}
