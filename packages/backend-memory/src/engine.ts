/**
 * The in-memory inverted index behind {@link MemoryIndex}: built in one pass, immutable afterwards.
 *
 * Ranking: BM25 per field × field weight; typo matches × 0.6 (1 edit) / 0.4 (2 edits) — a first-letter typo only when
 * no same-first-letter correction exists; prefix completions × 0.8;
 * synonyms × 0.8; documents must match every query term — when none does, documents matching the most terms are
 * returned (score × coverage²); an exact / leading match of the whole query on the head field × 3 / × 1.6.
 *
 * @module
 */
import {
  bm25,
  boundedDistance,
  FIRST_LETTER_MIN_LENGTH,
  firstLetterCandidate,
  idf,
  textOf,
  typoBudget,
  typoWeight,
  valuesOf,
  sortValue,
  type ParsedQuery,
  type QueryTerm,
  type ResolvedSchema,
} from '@edge-search/core';

export interface SerializedEngine {
  v: 2;
  /** field → term → [docIndex, termFreq, docIndex, termFreq, …] */
  postings: Record<string, Record<string, number[]>>;
  /** field → token count per doc */
  lengths: Record<string, number[]>;
  /** per doc: head-field terms joined by a space */
  heads: string[];
}

/** What {@link Engine.fromParts} adopts (array index = text field index of the schema). */
export interface EngineParts {
  postings: Array<Map<string, number[]>>;
  lengths: number[][];
  heads: string[];
}

export interface EngineMatch {
  /** [docIndex, score], best first (ties: lower doc index first). */
  ranked: Array<[number, number]>;
  /** Vocabulary terms the query reached (exact, typo, synonym). */
  terms: Set<string>;
  /** Prefixes completed. */
  prefixes: string[];
  /** Query term → correction used. */
  corrections: Map<string, string>;
  /** True when no document matched every term and partial matches were returned. */
  fallback?: boolean;
}

const PREFIX_WEIGHT = 0.8;
const SYNONYM_WEIGHT = 0.8;
const MAX_PREFIX_EXPANSIONS = 50;

export class Engine {
  readonly size: number;
  private readonly postings: Array<Map<string, number[]>>;
  private readonly lengths: number[][];
  private readonly avgLen: number[];
  private readonly heads: string[];
  private readonly vocab: string[];
  private readonly vocabSet: Set<string>;
  /** facet/filter field → values per doc */
  readonly keywords: Map<string, string[][]>;
  /** sortable field → value per doc */
  readonly sortValues: Map<string, Array<number | string | null>>;

  private constructor(
    private readonly schema: ResolvedSchema,
    parts: {
      postings: Array<Map<string, number[]>>;
      lengths: number[][];
      heads: string[];
      keywords: Map<string, string[][]>;
      sortValues: Map<string, Array<number | string | null>>;
    },
  ) {
    this.postings = parts.postings;
    this.lengths = parts.lengths;
    this.heads = parts.heads;
    this.keywords = parts.keywords;
    this.sortValues = parts.sortValues;
    this.size = parts.heads.length;
    this.avgLen = this.lengths.map((ls) => (ls.length ? ls.reduce((a, b) => a + b, 0) / ls.length : 0) || 1);
    const v = new Set<string>();
    for (const m of this.postings) for (const t of m.keys()) v.add(t);
    this.vocabSet = v;
    this.vocab = [...v].sort();
  }

  /** Builds the index over documents (array order = doc index). */
  static build(schema: ResolvedSchema, docs: readonly Record<string, unknown>[]): Engine {
    const a = schema.analyzer;
    const postings = schema.textFields.map(() => new Map<string, number[]>());
    const lengths = schema.textFields.map(() => new Array<number>(docs.length));
    const heads = new Array<string>(docs.length);
    docs.forEach((d, n) => {
      schema.textFields.forEach((f, fi) => {
        const toks = a.terms(textOf(d[f]));
        lengths[fi]![n] = toks.length;
        if (fi === 0) heads[n] = toks.join(' ');
        const tf = new Map<string, number>();
        for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);
        for (const [t, c] of tf) {
          const list = postings[fi]!.get(t);
          if (list) list.push(n, c);
          else postings[fi]!.set(t, [n, c]);
        }
      });
    });
    return new Engine(schema, { postings, lengths, heads, ...Engine.columns(schema, docs) });
  }

  /**
   * Assembles an engine from parts read incrementally (snapshot v3): postings per text field (term → [docIndex, tf,
   * …]), token counts per field and doc, head-field terms per doc. The arrays are adopted, not copied.
   */
  static fromParts(schema: ResolvedSchema, parts: EngineParts, docs: readonly Record<string, unknown>[]): Engine {
    if (parts.postings.length !== schema.textFields.length || parts.lengths.length !== schema.textFields.length)
      throw new Error('engine parts do not match the schema text fields');
    return new Engine(schema, { ...parts, ...Engine.columns(schema, docs) });
  }

  static restore(schema: ResolvedSchema, s: SerializedEngine, docs: readonly Record<string, unknown>[]): Engine {
    if (s.v !== 2) throw new Error(`unknown memory index format ${String((s as { v?: unknown }).v)}`);
    return new Engine(schema, {
      postings: schema.textFields.map((f) => new Map(Object.entries(s.postings[f] ?? {}))),
      lengths: schema.textFields.map((f) => s.lengths[f] ?? []),
      heads: s.heads,
      ...Engine.columns(schema, docs),
    });
  }

  private static columns(schema: ResolvedSchema, docs: readonly Record<string, unknown>[]) {
    const keywords = new Map<string, string[][]>();
    for (const f of new Set([...schema.filterable, ...schema.facets]))
      keywords.set(
        f,
        docs.map((d) => valuesOf(d[f])),
      );
    const sortValues = new Map<string, Array<number | string | null>>();
    for (const f of schema.sortable)
      sortValues.set(
        f,
        docs.map((d) => sortValue(d[f])),
      );
    return { keywords, sortValues };
  }

  /** Head-field terms of a doc (snapshot v3 writes it on the doc's line). */
  headOf(doc: number): string {
    return this.heads[doc] ?? '';
  }

  /** Token count per text field of a doc (snapshot v3 writes them on the doc's line). */
  lengthsOf(doc: number): number[] {
    return this.lengths.map((l) => l[doc] ?? 0);
  }

  /**
   * The postings in chunks of at most ~`maxNumbers` numbers each (one huge posting list is its own chunk): what
   * snapshot v3 writes, one chunk per line, so no serialization of the whole index exists at once.
   */
  *postingChunks(maxNumbers = 50_000): Generator<{ field: number; terms: Array<[string, number[]]> }> {
    for (let fi = 0; fi < this.postings.length; fi++) {
      let terms: Array<[string, number[]]> = [];
      let n = 0;
      for (const e of this.postings[fi]!) {
        if (terms.length && n + e[1].length > maxNumbers) {
          yield { field: fi, terms };
          terms = [];
          n = 0;
        }
        terms.push(e);
        n += e[1].length;
      }
      if (terms.length) yield { field: fi, terms };
    }
  }

  toJSON(): SerializedEngine {
    const postings: SerializedEngine['postings'] = {};
    const lengths: SerializedEngine['lengths'] = {};
    this.schema.textFields.forEach((f, fi) => {
      postings[f] = Object.fromEntries(this.postings[fi]!);
      lengths[f] = this.lengths[fi]!;
    });
    return { v: 2, postings, lengths, heads: this.heads };
  }

  /** Every document matching the query and allowed by `allow` (null = all), best first. */
  match(
    p: ParsedQuery,
    allow: Uint8Array | null,
    o: {
      fuzzy: boolean;
      docText: (doc: number, field: number) => string;
      /** Force all-words (`true`) or partial-match (`false`) semantics instead of deciding from the matches. */
      full?: boolean;
    },
  ): EngineMatch {
    const terms = new Set<string>();
    const prefixes: string[] = [];
    const corrections = new Map<string, string>();
    const N = this.size;
    const scores = new Map<number, number>();
    const matched = new Map<number, number>();

    // Exclusions first: a set of excluded docs.
    const excluded = new Set<number>();
    for (const t of p.exclude) for (const d of this.docsWith(t, o.docText)) excluded.add(d);

    p.include.forEach((qt, qi) => {
      const hitThisTerm = new Set<number>();
      const phraseDocs = qt.phrase ? this.docsWith(qt, o.docText) : null;
      const expansions: Array<[string, number]> = [];
      for (let ti = 0; ti < qt.terms.length; ti++) {
        const isLast = ti === qt.terms.length - 1;
        for (const e of this.expand(qt.terms[ti]!, qt.prefix && isLast, o.fuzzy && !qt.phrase, corrections, prefixes))
          expansions.push(e);
      }
      for (const [t, w] of expansions) {
        terms.add(t);
        this.schema.textFields.forEach((_, fi) => {
          const list = this.postings[fi]!.get(t);
          if (!list) return;
          const termIdf = idf(N, list.length / 2);
          for (let i = 0; i < list.length; i += 2) {
            const d = list[i]!;
            if ((allow && !allow[d]) || excluded.has(d) || (phraseDocs && !phraseDocs.has(d))) continue;
            const s = bm25(list[i + 1]!, this.lengths[fi]![d] ?? 0, this.avgLen[fi]!, termIdf);
            scores.set(d, (scores.get(d) ?? 0) + s * this.schema.weights[fi]! * w);
            hitThisTerm.add(d);
          }
        });
      }
      void qi;
      for (const d of hitThisTerm) matched.set(d, (matched.get(d) ?? 0) + 1);
    });

    const nTerms = p.include.length;
    let ranked: Array<[number, number]> = [];
    if (!nTerms) {
      // Exclusions only: every allowed doc not excluded, insertion order.
      for (let d = 0; d < N; d++) if ((!allow || allow[d]) && !excluded.has(d)) ranked.push([d, 0]);
      return { ranked, terms, prefixes, corrections };
    }
    let full = false;
    for (const c of matched.values()) if (c === nTerms) full = true;
    if (o.full !== undefined) full = o.full;
    const head = p.headTerms.join(' ');
    for (const [d, s] of scores) {
      const cov = (matched.get(d) ?? 0) / nTerms;
      if (full && cov < 1) continue; // AND semantics whenever at least one document matches everything
      let v = s * cov * cov;
      const h = this.heads[d];
      if (h && head) {
        if (h === head) v *= 3;
        else if (h.startsWith(head + ' ') || (p.include.at(-1)?.prefix && h.startsWith(head))) v *= 1.6;
      }
      ranked.push([d, Math.round(v * 1e6) / 1e6]);
    }
    ranked = ranked.sort((a, b) => b[1] - a[1] || a[0] - b[0]);
    return { ranked, terms, prefixes, corrections, fallback: !full && nTerms > 1 && ranked.length > 0 };
  }

  /** Docs containing a term / phrase exactly (no typos), across text fields. */
  private docsWith(qt: QueryTerm, docText: (doc: number, field: number) => string): Set<number> {
    let set = new Set<number>();
    let first = true;
    for (const t of qt.terms) {
      const s = new Set<number>();
      for (const m of this.postings) {
        const list = m.get(t);
        if (list) for (let i = 0; i < list.length; i += 2) s.add(list[i]!);
      }
      set = first ? s : new Set([...set].filter((d: number) => s.has(d)));
      first = false;
      if (!set.size) return set;
    }
    if (qt.terms.length < 2) return set;
    // Phrase: check adjacency in some field's token sequence.
    const out = new Set<number>();
    const want = qt.terms.join(' ');
    for (const d of set)
      for (let fi = 0; fi < this.schema.textFields.length; fi++) {
        const seq = ' ' + this.schema.analyzer.terms(docText(d, fi)).join(' ') + ' ';
        if (seq.includes(' ' + want + ' ')) {
          out.add(d);
          break;
        }
      }
    return out;
  }

  /** Vocabulary terms a query term reaches, with weights. */
  private expand(
    term: string,
    prefix: boolean,
    fuzzy: boolean,
    corrections: Map<string, string>,
    prefixes: string[],
  ): Array<[string, number]> {
    const out = new Map<string, number>();
    const put = (t: string, w: number) => out.set(t, Math.max(out.get(t) ?? 0, w));
    if (this.vocabSet.has(term)) put(term, 1);
    for (const s of this.schema.analyzer.synonyms(term)) if (this.vocabSet.has(s)) put(s, SYNONYM_WEIGHT);
    let completions = 0;
    if (prefix) {
      prefixes.push(term);
      let i = lowerBound(this.vocab, term);
      while (i < this.vocab.length && this.vocab[i]!.startsWith(term) && completions < MAX_PREFIX_EXPANSIONS) {
        if (this.vocab[i] !== term) put(this.vocab[i]!, PREFIX_WEIGHT);
        i++;
        completions++;
      }
    }
    const budget = fuzzy ? typoBudget(term.length) : 0;
    if (budget && !this.vocabSet.has(term) && !completions) {
      let best: [string, number] | null = null;
      for (const v of this.vocab) {
        if (Math.abs(v.length - term.length) > budget || v[0] !== term[0]) continue;
        const dist = boundedDistance(term, v, budget);
        if (dist > budget) continue;
        put(v, typoWeight(dist));
        if (!best || dist < best[1]) best = [v, dist];
      }
      // A typo in the first letter: only when no same-first-letter correction exists (bounded: one more scan with a
      // two-character test before the edit distance).
      if (!best && term.length >= FIRST_LETTER_MIN_LENGTH)
        for (const v of this.vocab) {
          if (Math.abs(v.length - term.length) > budget || !firstLetterCandidate(term, v)) continue;
          const dist = boundedDistance(term, v, budget);
          if (dist > budget) continue;
          put(v, typoWeight(dist));
          if (!best || dist < best[1]) best = [v, dist];
        }
      if (best) corrections.set(term, best[0]);
    }
    return [...out];
  }
}

function lowerBound(arr: readonly string[], x: string): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid]! < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
