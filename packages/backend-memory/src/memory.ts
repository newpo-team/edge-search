/**
 * Backend `memory`: the whole index in the isolate's memory; its snapshot is an immutable, versioned, gzipped object in
 * R2 (`<name>/<version>/memory.json.gz`). Documents live in a Map; a write marks the index stale and the next search
 * rebuilds it in one pass (batch your upserts). Fit: up to ~50k short documents — cap by snapshot size (keep it at
 * ≤ ~5–10 MB gzipped) rather than by count.
 *
 * Snapshot format v3 (written after 0.2.0) is gzipped NDJSON, streamed both ways so a Worker never holds the compressed
 * object, its text and the parsed snapshot at once (docs/architecture.md#memory-snapshots):
 *
 *     {"v":3,"backend":"memory","name":…,"version":…,"fingerprint":…,"nextSeq":…,"docs":N,"fields":[…]}
 *     {"s":seq,"h":"head terms","n":[tokens per text field],"d":{…document…}}      × N, in index order
 *     {"p":fieldIndex,"t":[["term",[doc,tf,doc,tf,…]],…]}                          posting chunks (≤ ~50k numbers)
 *     {"end":true,"docs":N,"chunks":C}                                             trailer (detects truncation)
 *
 * v2 snapshots (one JSON object) are still read; any other version is rebuilt from the source.
 *
 * @module
 */
import {
  annotate,
  checkCollapse,
  checkFacets,
  disjunctiveFields,
  withoutField,
  checkSort,
  compareValues,
  decodeCursor,
  DEFAULT_FACET_LIMIT,
  docId,
  encodeCursor,
  blobStream,
  gunzipText,
  gzipStream,
  ndjsonStream,
  putStream,
  readLines,
  makeMatcher,
  normalize,
  surfaceForm,
  matchesFilters,
  boostMultiplier,
  checkNear,
  DISTANCE,
  distanceKm,
  pointOf,
  resolveRanking,
  ms,
  normalizeFilters,
  now,
  paging,
  parseQuery,
  project,
  queryKey,
  resolveSchema,
  SearchError,
  storedPart,
  textOf,
  topValues,
  type BlobStore,
  type Doc,
  type ResolvedSchema,
  type SearchHit,
  type SearchIndex,
  type SearchRequest,
  type SearchResponse,
  type SearchSchema,
  type SortKey,
  type WriteResult,
} from '@edge-search/core';
import { Engine, type SerializedEngine } from './engine.js';

/** First line of a v3 snapshot (see the module docs). */
export interface SnapshotHeader {
  v: 3;
  backend: 'memory';
  name: string;
  version: string;
  fingerprint: string;
  nextSeq: number;
  docs: number;
  /** Text fields, in posting-field order. */
  fields: string[];
}

/** The v2 snapshot: one JSON object (what {@link MemoryIndex.toSnapshot} returns; still readable from R2). */
export interface MemorySnapshot<D extends Doc = Doc> {
  v: 2;
  backend: 'memory';
  name: string;
  version: string;
  /** Schema fingerprint the index was built with; a mismatch means "rebuild". */
  fingerprint: string;
  nextSeq: number;
  seqs: number[];
  docs: D[];
  index: SerializedEngine;
}

/** The R2 key of a snapshot. Names may contain `/` (kept as path separators); other characters are escaped. */
export const snapshotKey = (name: string, version: string): string =>
  `${name.split('/').map(encodeURIComponent).join('/')}/${encodeURIComponent(version)}/memory.json.gz`;

/** Resume point: sort values, score, insertion sequence; `t` pins the time recency boosts were computed at. */
type CursorState = { v: unknown[] | null; s: number; q: number; t?: number };

export class MemoryIndex<D extends Doc = Doc> implements SearchIndex<D> {
  readonly backend = 'memory' as const;
  readonly resolved: ResolvedSchema<D>;
  private docs = new Map<string, D>();
  private seqs = new Map<string, number>();
  private nextSeq = 1;
  private engine: Engine | null = null;
  private order: D[] = [];
  private orderSeq: number[] = [];

  constructor(
    readonly name: string,
    readonly schema: SearchSchema<D>,
    public version: string = '1',
    docs?: Iterable<D>,
    private readonly store?: BlobStore,
  ) {
    this.resolved = resolveSchema(schema);
    if (docs) this.put(docs);
  }

  /** Thaws a snapshot (from {@link MemoryIndex.toSnapshot} or R2). Throws on a format or schema mismatch. */
  static fromSnapshot<D extends Doc>(schema: SearchSchema<D>, s: MemorySnapshot<D>, store?: BlobStore): MemoryIndex<D> {
    if (s?.v !== 2 || s.backend !== 'memory') throw new SearchError('schema_mismatch', 'not a v2 memory snapshot');
    const m = new MemoryIndex<D>(s.name, schema, s.version, undefined, store);
    if (s.fingerprint !== m.resolved.fingerprint)
      throw new SearchError('schema_mismatch', 'snapshot was built with a different schema');
    if (s.seqs.length !== s.docs.length) throw new SearchError('schema_mismatch', 'corrupt snapshot');
    s.docs.forEach((d, i) => {
      const id = docId(m.resolved, d);
      m.docs.set(id, d);
      m.seqs.set(id, s.seqs[i]!);
    });
    m.nextSeq = s.nextSeq;
    m.order = s.docs;
    m.orderSeq = s.seqs;
    m.engine = Engine.restore(m.resolved, s.index, s.docs);
    if (m.engine.size !== m.docs.size)
      throw new SearchError('schema_mismatch', 'snapshot index and documents disagree');
    return m;
  }

  /**
   * Thaws a snapshot from a byte stream of its (already gunzipped) NDJSON, building the index as lines arrive: peak
   * memory ≈ the loaded index plus one line. Reads v3, and v2 (one line, so buffered as before). Throws a
   * `schema_mismatch` SearchError on an unknown version, another schema or a corrupt / truncated snapshot.
   */
  static async fromStream<D extends Doc>(
    schema: SearchSchema<D>,
    stream: ReadableStream<Uint8Array>,
    store?: BlobStore,
  ): Promise<MemoryIndex<D>> {
    const bad = (why: string) => new SearchError('schema_mismatch', `corrupt snapshot: ${why}`);
    // Our own lines are bounded (≤ ~50k numbers or one document); a v2 snapshot is one long line.
    const lines = readLines(stream, { maxLineLength: Infinity });
    let n = 0;
    const parse = (raw: string): Record<string, unknown> => {
      n++;
      try {
        return JSON.parse(raw) as Record<string, unknown>;
      } catch {
        throw bad(`line ${n} is not JSON`);
      }
    };
    const first = await lines.next();
    if (first.done) throw bad('empty');
    const head = parse(first.value);
    if (head.v === 2) {
      await lines.return(undefined);
      return MemoryIndex.fromSnapshot(schema, head as unknown as MemorySnapshot<D>, store);
    }
    if (head.v !== 3 || head.backend !== 'memory')
      throw new SearchError('schema_mismatch', `unknown memory snapshot format ${JSON.stringify(head.v)}`);
    const h = head as unknown as SnapshotHeader;
    const m = new MemoryIndex<D>(h.name, schema, h.version, undefined, store);
    if (h.fingerprint !== m.resolved.fingerprint)
      throw new SearchError('schema_mismatch', 'snapshot was built with a different schema');
    const F = m.resolved.textFields.length;
    const docs: D[] = [];
    const seqs: number[] = [];
    const heads: string[] = [];
    const lengths = Array.from({ length: F }, () => [] as number[]);
    const postings = Array.from({ length: F }, () => new Map<string, number[]>());
    let chunks = 0;
    let ended = false;
    for await (const raw of lines) {
      if (!raw) continue;
      if (ended) throw bad('data after the trailer');
      const r = parse(raw);
      if ('d' in r) {
        if (chunks) throw bad(`line ${n}: document after postings`);
        const ls = r.n as number[];
        docs.push(r.d as D);
        seqs.push(r.s as number);
        heads.push(r.h as string);
        for (let fi = 0; fi < F; fi++) lengths[fi]!.push(ls[fi] ?? 0);
      } else if ('p' in r) {
        const map = postings[r.p as number];
        if (!map) throw bad(`line ${n}: unknown field ${String(r.p)}`);
        for (const [t, list] of r.t as Array<[string, number[]]>) map.set(t, list);
        chunks++;
      } else if (r.end === true) {
        if (r.docs !== docs.length || r.chunks !== chunks || h.docs !== docs.length) throw bad('counts disagree');
        ended = true;
      } else throw bad(`line ${n}: unknown record`);
    }
    if (!ended) throw bad('truncated');
    docs.forEach((d, i) => {
      const id = docId(m.resolved, d);
      m.docs.set(id, d);
      m.seqs.set(id, seqs[i]!);
    });
    if (m.docs.size !== docs.length) throw bad('duplicate ids');
    m.nextSeq = h.nextSeq;
    m.order = docs;
    m.orderSeq = seqs;
    m.engine = Engine.fromParts(m.resolved, { postings, lengths, heads }, docs);
    return m;
  }

  async upsert(docs: Iterable<D>): Promise<WriteResult> {
    return { count: this.put(docs) };
  }

  async remove(ids: Iterable<string>): Promise<WriteResult> {
    let count = 0;
    for (const raw of ids) {
      const id = String(raw);
      if (this.docs.delete(id)) {
        this.seqs.delete(id);
        count++;
      }
    }
    if (count) this.engine = null;
    return { count };
  }

  async get(ids: readonly string[]): Promise<D[]> {
    const out: D[] = [];
    for (const id of ids) {
      const d = this.docs.get(String(id));
      if (d) out.push(d);
    }
    return out;
  }

  async count(): Promise<number> {
    return this.docs.size;
  }

  async search(req: SearchRequest = {}): Promise<SearchResponse<D>> {
    return this.searchSync(req);
  }

  /** The memory backend never waits: {@link MemoryIndex.search}, synchronously. */
  searchSync(req: SearchRequest = {}): SearchResponse<D> {
    const t0 = now();
    const s = this.resolved;
    const filters = normalizeFilters(s, req.filters);
    const near = checkNear(s, req.near);
    const sort = checkSort(s, req.sort, near);
    const facetFields = checkFacets(s, req.facets);
    const collapse = checkCollapse(s, req);
    const { limit, page: askedPage } = paging(req);
    const parsed = parseQuery(req.q, s.analyzer, { prefix: req.prefix });
    const engine = this.built();
    const key = queryKey(req);
    const after = req.cursor ? decodeCursor<CursorState>(key, req.cursor) : null;
    // Recency boosts default to "now": pin it for the whole cursor walk so scores don't drift between pages.
    const pinned = after?.t ?? Date.now();
    const ranking = resolveRanking(s, req, pinned);

    const disjunctive = disjunctiveFields(req, facetFields, filters);
    // Base filters: everything except the conditions on disjunctive facet fields (checked per facet when counting).
    const base = disjunctive.reduce(withoutField, filters);
    const rest = filters.filter((f) => !base.includes(f));
    let allow: Uint8Array | null = null;
    let baseAllow: Uint8Array | null = null;
    // Distance from the `near` point per document (NaN: no point).
    const dist: Float64Array | null = near ? new Float64Array(engine.size) : null;
    if (filters.length || near) {
      allow = new Uint8Array(engine.size);
      if (disjunctive.length) baseAllow = new Uint8Array(engine.size);
      this.order.forEach((d, i) => {
        if (dist) {
          const p = pointOf(s, d);
          dist[i] = p ? distanceKm(near!, p[0], p[1]) : NaN;
          if (!(dist[i]! <= near!.radiusKm)) return;
        }
        if (!matchesFilters(d, base)) return;
        if (baseAllow) baseAllow[i] = 1;
        if (matchesFilters(d, rest)) allow![i] = 1;
      });
    }
    const matchOpts = {
      fuzzy: req.fuzzy !== false,
      docText: (d: number, fi: number) => textOf(this.order[d]?.[s.textFields[fi]!]),
    };
    const m = parsed.onlyStopWords
      ? { ranked: [] as Array<[number, number]>, terms: new Set<string>(), prefixes: [], corrections: new Map() }
      : engine.match(parsed, allow, matchOpts);
    let ranked = m.ranked;
    // Ranking boosts multiply BM25 scores of text queries (exactly, over every match).
    if (ranking && parsed.include.length && !sort.length) {
      ranked = ranked
        .map(([d, sc]): [number, number] => {
          const v = sc * boostMultiplier(ranking, (f) => engine.sortValues.get(f)?.[d]);
          return [d, v === 0 ? 0 : Number(v.toPrecision(10))];
        })
        .sort((a, b) => b[1] - a[1] || a[0] - b[0]);
    }
    const distCol = dist ? Array.from(dist, (x) => (Number.isNaN(x) ? null : Math.round(x * 1000) / 1000)) : [];
    const sortCols = sort.map((k) => (k.field === DISTANCE ? distCol : engine.sortValues.get(k.field)!));
    const keyOf = (d: number, score: number): CursorState => ({
      v: sort.length ? sortCols.map((c) => c[d] ?? null) : null,
      s: score,
      q: this.orderSeq[d]!,
      ...(ranking ? { t: pinned } : {}),
    });
    const cmp = (a: CursorState, b: CursorState) => compareKeys(sort, a, b);
    if (sort.length) ranked = [...ranked].sort((a, b) => cmp(keyOf(a[0], a[1]), keyOf(b[0], b[1])));

    // Collapse: the best match per value (ranked is in result order, so the first one seen), with the group's size.
    let units = ranked;
    const groups = new Map<number, { value: string | null; count: number }>();
    if (collapse) {
      const col = engine.keywords.get(collapse.field)!;
      const best = new Map<string, { value: string | null; count: number }>();
      units = [];
      for (const u of ranked) {
        const value = col[u[0]]?.[0] ?? null;
        const g = value === null ? undefined : best.get(value);
        if (g) g.count++;
        else {
          const ng = { value, count: 1 };
          if (value !== null) best.set(value, ng);
          groups.set(u[0], ng);
          units.push(u);
        }
      }
    }
    const total = units.length;
    const pages = Math.max(1, Math.ceil(total / limit));
    let start: number;
    if (after) {
      // Groups are in the order of their best hits: resume after the last group shown.
      start = units.findIndex(([d, sc]) => cmp(keyOf(d, sc), after) > 0);
      if (start < 0) start = total;
    } else start = (Math.min(askedPage, pages) - 1) * limit;
    const slice = units.slice(start, start + limit);

    const facets: Record<string, Record<string, number>> = {};
    // Disjunctive facets: one more match over the base filters, in the same all-words / partial mode as the results.
    const wide =
      disjunctive.length && !parsed.onlyStopWords
        ? engine.match(parsed, baseAllow, { ...matchOpts, full: !('fallback' in m && m.fallback) }).ranked
        : [];
    const others = new Map(disjunctive.map((f) => [f, rest.filter((x) => x.field !== f)]));
    for (const f of facetFields) {
      const col = engine.keywords.get(f)!;
      const c = new Map<string, number>();
      const own = others.get(f);
      if (own) {
        for (const [d] of wide)
          if (own.length === 0 || matchesFilters(this.order[d]!, own))
            for (const v of col[d] ?? []) c.set(v, (c.get(v) ?? 0) + 1);
      } else for (const [d] of ranked) for (const v of col[d] ?? []) c.set(v, (c.get(v) ?? 0) + 1);
      facets[f] = topValues(c, req.facetLimit ?? DEFAULT_FACET_LIMIT);
    }

    const matcher = makeMatcher(m.terms, m.prefixes);
    const hits: SearchHit<D>[] = slice.map(([d, score]) => {
      const doc = this.order[d]!;
      const hit: SearchHit<D> = { id: docId(s, doc), score };
      const shown = project(storedPart(s, doc), req.fields);
      if (shown) hit.doc = shown;
      if (sort.length) hit.sort = sortCols.map((c) => c[d] ?? null);
      if (req.hitCursors) hit.cursor = encodeCursor(key, keyOf(d, score));
      if (dist && !Number.isNaN(dist[d]!)) hit.distanceKm = Math.round(dist[d]! * 1000) / 1000;
      const g = groups.get(d);
      if (g) hit.group = { ...g };
      Object.assign(hit, annotate(doc, s.textFields, s.analyzer, matcher, req));
      return hit;
    });
    const lastHit = slice.at(-1);
    const more = start + slice.length < total;
    const res: SearchResponse<D> = {
      hits,
      facets,
      total,
      totalExact: true,
      facetsExact: true,
      page: Math.floor(start / limit) + 1,
      pages,
      limit,
      cursor: more && lastHit ? encodeCursor(key, keyOf(lastHit[0], lastHit[1])) : null,
      took: ms(now() - t0),
      version: this.version,
    };
    if (collapse) {
      res.collapseExact = true;
      res.meta = { matches: ranked.length };
    }
    if ('fallback' in m && m.fallback) res.meta = { ...res.meta, fallback: true };
    if (m.corrections.size)
      res.suggestion = suggest(
        parsed.include.map((t) => t.raw),
        m.corrections,
        s,
      );
    return res;
  }

  toSnapshot(): MemorySnapshot<D> {
    const engine = this.built();
    return {
      v: 2,
      backend: 'memory',
      name: this.name,
      version: this.version,
      fingerprint: this.resolved.fingerprint,
      nextSeq: this.nextSeq,
      seqs: this.orderSeq,
      docs: this.order,
      index: engine.toJSON(),
    };
  }

  /**
   * The v3 snapshot, one JSON line at a time (no newline), generated lazily from the live index (see the module
   * docs). Later writes don't affect a walk in progress: it serializes the index as built when it started.
   */
  *snapshotLines(): Generator<string> {
    const engine = this.built();
    const order = this.order;
    const seqs = this.orderSeq;
    const header: SnapshotHeader = {
      v: 3,
      backend: 'memory',
      name: this.name,
      version: this.version,
      fingerprint: this.resolved.fingerprint,
      nextSeq: this.nextSeq,
      docs: order.length,
      fields: [...this.resolved.textFields],
    };
    yield JSON.stringify(header);
    for (let i = 0; i < order.length; i++)
      yield JSON.stringify({ s: seqs[i], h: engine.headOf(i), n: engine.lengthsOf(i), d: order[i] });
    let chunks = 0;
    for (const c of engine.postingChunks()) {
      chunks++;
      yield JSON.stringify({ p: c.field, t: c.terms });
    }
    yield JSON.stringify({ end: true, docs: order.length, chunks });
  }

  /**
   * Streams the v3 snapshot to the store as `<name>/<version>/memory.json.gz` (immutable: new version, new key):
   * serialized, gzipped and uploaded part by part, so it holds at most one upload part (8 MiB) beyond the index.
   */
  async snapshot(): Promise<string | null> {
    if (!this.store) return null;
    const key = snapshotKey(this.name, this.version);
    await putStream(this.store, key, ndjsonStream(this.snapshotLines()).pipeThrough(gzipStream()), {
      httpMetadata: { contentType: 'application/x-ndjson', contentEncoding: 'gzip' },
      customMetadata: { docs: String(this.docs.size), fingerprint: this.resolved.fingerprint, format: '3' },
    });
    return key;
  }

  /** Every document in index order, `pageSize` per page (exports; no copy of the whole index). */
  async *export(pageSize = 1000): AsyncGenerator<D[]> {
    this.built();
    const order = this.order;
    for (let i = 0; i < order.length; i += pageSize) yield order.slice(i, i + pageSize);
  }

  private put(docs: Iterable<D>): number {
    let n = 0;
    for (const d of docs) {
      const id = docId(this.resolved, d);
      this.docs.set(id, d);
      if (!this.seqs.has(id)) this.seqs.set(id, this.nextSeq++);
      n++;
    }
    if (n) this.engine = null;
    return n;
  }

  private built(): Engine {
    if (!this.engine) {
      this.order = [...this.docs.values()];
      this.orderSeq = this.order.map((d) => this.seqs.get(docId(this.resolved, d))!);
      this.engine = Engine.build(this.resolved, this.order);
    }
    return this.engine;
  }
}

/** Sort keys (nulls last in both directions), then score desc, then insertion order. */
function compareKeys(sort: readonly SortKey[], a: CursorState, b: CursorState): number {
  for (let i = 0; i < sort.length; i++) {
    const x = a.v?.[i] ?? null;
    const y = b.v?.[i] ?? null;
    const c = compareValues(x, y);
    if (c) return sort[i]!.dir === 'desc' && x !== null && y !== null ? -c : c;
  }
  if (a.s !== b.s) return b.s - a.s;
  return a.q - b.q;
}

/** "Did you mean": the typed words with corrected terms swapped in. */
export function suggest(raw: readonly string[], corrections: ReadonlyMap<string, string>, s: ResolvedSchema): string {
  return raw
    .map((w) => {
      const terms = s.analyzer.terms(w.replace(/"/g, ''));
      return terms.some((t) => corrections.has(t))
        ? terms.map((t) => (corrections.has(t) ? surfaceForm(normalize(w), corrections.get(t)!) : t)).join(' ')
        : w;
    })
    .join(' ');
}

/**
 * Streams the snapshot of `name` @ `version` into an index ({@link MemoryIndex.fromStream}); null when the key doesn't
 * exist. Throws on an unusable snapshot (callers rebuild from the source).
 */
export async function loadIndex<D extends Doc>(
  store: BlobStore,
  name: string,
  version: string,
  schema: SearchSchema<D>,
): Promise<MemoryIndex<D> | null> {
  const obj = await store.get(snapshotKey(name, version));
  if (!obj) return null;
  return MemoryIndex.fromStream(schema, await blobStream(obj, { gzip: true }), store);
}

/**
 * Loads a v2 snapshot as one object, buffering the compressed bytes, the text and the parsed object at once.
 * @deprecated Reads v2 only and peaks at ~3× the index size; use {@link loadIndex}.
 */
export async function loadSnapshot<D extends Doc>(
  store: BlobStore,
  name: string,
  version: string,
): Promise<MemorySnapshot<D> | null> {
  const obj = await store.get(snapshotKey(name, version));
  if (!obj) return null;
  return JSON.parse(await gunzipText(await obj.arrayBuffer())) as MemorySnapshot<D>;
}
