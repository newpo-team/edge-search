/**
 * `HybridIndex`: a keyword index (any edge-search backend) plus one or more vector spaces (Cloudflare Vectorize),
 * queried in parallel and fused with weighted reciprocal rank fusion.
 *
 * - The keyword index is the source of truth: it stores the documents, answers facets and totals, and every vector
 *   candidate is checked against it (a vector whose document is gone, or that fails the request's filters or tenant,
 *   is dropped). So a stale or failed vector write can cost recall, never correctness or isolation.
 * - Writes embed first (no side effects), then write the keyword index, then the vectors. Every step is an idempotent
 *   upsert / delete: retrying a failed call converges.
 *
 * @module
 */
import {
  checkFacets,
  decodeCursor,
  docId,
  encodeCursor,
  hash53,
  matchesFilters,
  normalizeFilters,
  now,
  paging,
  project,
  queryKey,
  resolveSchema,
  SearchError,
  textOf,
  topValues,
  valuesOf,
  type Doc,
  type ResolvedSchema,
  type SearchIndex,
  type SearchResponse,
  type SearchSchema,
} from '@edge-search/core';
import { weightedRrf, type RankedList } from './fusion.js';
import type {
  HitExplanation,
  HybridHit,
  HybridIndexOptions,
  HybridMeta,
  HybridMode,
  HybridRequestOptions,
  HybridResponse,
  HybridSearchRequest,
  HybridWriteResult,
  MetadataType,
  SpaceMeta,
  SpaceWriteResult,
  VectorRecord,
  VectorSpace,
} from './types.js';
import { byteLength, translateFilters, vectorMetadata, VECTORIZE_LIMITS } from './vectors.js';

const SPACE_NAME = /^[a-z][a-z0-9_]{0,31}$/;
const DEFAULT_CANDIDATES = 50;
const DEFAULT_FALLBACK_WEIGHT = 0.25;
const MAX_KEYWORD_CANDIDATES = 1000;

interface ResolvedSpace<D extends Doc> extends VectorSpace<D> {
  dims: number;
  text: ((doc: D) => string) | null;
}

export class HybridIndex<D extends Doc = Doc> implements SearchIndex<D> {
  readonly backend = 'hybrid';
  readonly name: string;
  readonly schema: SearchSchema<D>;
  readonly keyword: SearchIndex<D>;
  readonly spaces: readonly ResolvedSpace<D>[];
  /** Metadata fields mirrored to every vector (incl. the tenant in `filter` mode). */
  readonly metadata: Readonly<Record<string, MetadataType>>;
  private readonly resolved: ResolvedSchema<D>;
  private readonly o: HybridIndexOptions<D>;
  private readonly batch: number;

  constructor(o: HybridIndexOptions<D>) {
    this.o = o;
    this.keyword = o.keyword;
    this.name = o.keyword.name;
    this.schema = o.keyword.schema;
    this.resolved = resolveSchema(o.keyword.schema);
    this.batch = Math.max(1, Math.min(VECTORIZE_LIMITS.batch, o.vectorBatch ?? VECTORIZE_LIMITS.batch));
    const bad = (m: string): never => {
      throw new SearchError('invalid_schema', `hybrid index ${this.name}: ${m}`);
    };
    if (!o.spaces?.length) bad('needs at least one vector space');
    const names = new Set<string>();
    this.spaces = o.spaces.map((s) => {
      if (!SPACE_NAME.test(s.name) || s.name === 'keyword') bad(`invalid space name ${JSON.stringify(s.name)}`);
      if (names.has(s.name)) bad(`duplicate space ${s.name}`);
      names.add(s.name);
      if (!s.store) bad(`space ${s.name} needs a store`);
      if (!s.embedder && !s.vectorField) bad(`space ${s.name} needs an embedder or a vectorField`);
      const dims = s.dimensions ?? s.embedder?.dimensions;
      if (!dims || dims < 1 || dims > VECTORIZE_LIMITS.dimensions) bad(`space ${s.name}: dimensions must be 1…1536`);
      if (s.embedder && s.dimensions && s.embedder.dimensions !== s.dimensions)
        bad(`space ${s.name}: embedder has ${s.embedder.dimensions} dimensions, space ${s.dimensions}`);
      return { ...s, dims: dims!, text: s.embedder ? textGetter(s.embed, this.resolved.textFields) : null };
    });
    const metadata: Record<string, MetadataType> = { ...(o.metadata ?? {}) };
    const stored = this.resolved.stored;
    for (const f of Object.keys(metadata))
      if (!this.resolved.filterable.has(f) && !this.resolved.sortable.has(f))
        bad(`metadata field ${f} is neither filterable nor sortable in the schema`);
    if (o.tenant) {
      const f = o.tenant.field;
      if (!this.resolved.filterable.has(f)) bad(`tenant field ${f} must be filterable`);
      if (stored && !stored.includes(f)) bad(`tenant field ${f} must be stored (vector hits are checked against it)`);
      if ((o.tenant.mode ?? 'filter') === 'filter') metadata[f] = 'string';
      else delete metadata[f];
    }
    if (Object.keys(metadata).length > VECTORIZE_LIMITS.metadataIndexes)
      bad(`at most ${VECTORIZE_LIMITS.metadataIndexes} metadata fields (Vectorize metadata indexes per index)`);
    // Every filter must be checkable on vector candidates: mirrored, or stored.
    if (stored)
      for (const f of [...this.resolved.filterable, ...this.resolved.sortable])
        if (!stored.includes(f) && !metadata[f]) bad(`field ${f} must be stored or mirrored in metadata`);
    this.metadata = metadata;
  }

  get version(): string {
    return this.keyword.version;
  }

  /** The Vectorize metadata indexes this configuration needs, per space — create them before writing vectors. */
  requiredMetadataIndexes(): Array<{ property: string; type: MetadataType }> {
    return Object.entries(this.metadata).map(([property, type]) => ({ property, type }));
  }

  /** Wrangler commands creating a space's Vectorize index and its metadata indexes. */
  setupCommands(
    indexNames: Record<string, string>,
    metric: 'cosine' | 'euclidean' | 'dot-product' = 'cosine',
  ): string[] {
    return this.spaces.flatMap((s) => {
      const n = indexNames[s.name] ?? `${this.name}-${s.name}`;
      return [
        `npx wrangler vectorize create ${n} --dimensions ${s.dims} --metric ${metric}`,
        ...this.requiredMetadataIndexes().map(
          (m) => `npx wrangler vectorize create-metadata-index ${n} --property-name ${m.property} --type ${m.type}`,
        ),
      ];
    });
  }

  // ------------------------------------------------------------------------------------------------- writes ----

  /**
   * Inserts or replaces documents in the keyword index and their vectors in every space. Order: embed (no side
   * effects) → keyword upsert → vector upserts / deletes. Idempotent: retry the whole call after a failure.
   */
  async upsert(docs: Iterable<D>): Promise<HybridWriteResult> {
    const byId = new Map<string, D>();
    for (const d of docs) byId.set(this.vectorId(d), d);
    const list = [...byId.values()];
    const plan = await this.planVectors(list, this.spaces, true);
    const stripFields = this.spaces.map((s) => s.vectorField).filter((f): f is string => !!f);
    const kw = await this.keyword.upsert(stripFields.length ? list.map((d) => strip(d, stripFields)) : list);
    const vectors = await this.applyPlan(plan);
    return { ...kw, vectors };
  }

  /** Removes documents from the keyword index, then their vectors from every space (unknown ids are ignored). */
  async remove(ids: Iterable<string>): Promise<HybridWriteResult> {
    const all = [...new Set([...ids].map(String))];
    const kw = await this.keyword.remove(all);
    const vectors: Record<string, SpaceWriteResult> = {};
    for (const s of this.spaces) {
      const r = (vectors[s.name] = emptyResult());
      for (let i = 0; i < all.length; i += this.batch) {
        const chunk = all.slice(i, i + this.batch).filter((id) => byteLength(id) <= VECTORIZE_LIMITS.idBytes);
        if (!chunk.length) continue;
        pushMutation(r, await s.store.deleteByIds(chunk));
        r.deleted += chunk.length;
      }
    }
    return { ...kw, vectors };
  }

  /**
   * Writes vectors you computed for documents already in the keyword index (e.g. multimodal frame embeddings that
   * arrive after the clip was indexed). Ids missing from the keyword index are skipped and returned in `missing`
   * (no orphan vectors).
   */
  async setVectors(
    space: string,
    items: Iterable<{ id: string; values: number[] }>,
  ): Promise<SpaceWriteResult & { missing: string[] }> {
    const s = this.space(space);
    const want = new Map<string, number[]>();
    for (const it of items) want.set(String(it.id), checkVector(s, it.values, `vector ${it.id}`));
    const result = { ...emptyResult(), missing: [] as string[] };
    const ids = [...want.keys()];
    for (let i = 0; i < ids.length; i += this.batch) {
      const chunk = ids.slice(i, i + this.batch);
      const docs = new Map((await this.keyword.get(chunk)).map((d) => [docId(this.resolved, d), d]));
      const records: VectorRecord[] = [];
      for (const id of chunk) {
        const d = docs.get(id);
        if (!d) result.missing.push(id);
        else records.push(this.record(id, d, want.get(id)!));
      }
      if (records.length) {
        pushMutation(result, await s.store.upsert(records));
        result.upserted += records.length;
      }
    }
    return result;
  }

  /**
   * Embeds and writes vectors for documents already stored in the keyword index — the backfill step. Only spaces
   * with an embedder (or documents carrying their `vectorField`) are written. Pass a page of stored documents.
   */
  async indexVectors(
    docs: readonly D[],
    o: { spaces?: readonly string[] } = {},
  ): Promise<Record<string, SpaceWriteResult>> {
    const spaces = o.spaces ? o.spaces.map((n) => this.space(n)) : this.spaces;
    return this.applyPlan(await this.planVectors(docs, spaces, false));
  }

  /**
   * Streams stored documents (e.g. `sqliteIndex.export()`) through {@link indexVectors}, one page at a time — the
   * backfill for an existing keyword index. Memory stays bounded by one page.
   */
  async backfill(
    pages: AsyncIterable<readonly D[]>,
    o: { spaces?: readonly string[]; onPage?: (done: number) => void | Promise<void> } = {},
  ): Promise<{ docs: number; vectors: Record<string, SpaceWriteResult> }> {
    let docs = 0;
    const total: Record<string, SpaceWriteResult> = {};
    for await (const page of pages) {
      const r = await this.indexVectors(page, o);
      docs += page.length;
      for (const [k, v] of Object.entries(r)) {
        const t = (total[k] ??= emptyResult());
        t.upserted += v.upserted;
        t.deleted += v.deleted;
        t.embedded += v.embedded;
        t.mutationIds.push(...v.mutationIds.slice(-1)); // the last id per page is enough to track progress
      }
      await o.onPage?.(docs);
    }
    return { docs, vectors: total };
  }

  /** `describe()` of every space's store (vector count, last processed mutation). */
  async vectorStatus(): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    await Promise.all(
      this.spaces.map(async (s) => {
        out[s.name] = s.store.describe ? await s.store.describe().catch((e: unknown) => ({ error: String(e) })) : null;
      }),
    );
    return out;
  }

  get(ids: readonly string[]): Promise<D[]> {
    return this.keyword.get(ids);
  }

  count(): Promise<number> {
    return this.keyword.count();
  }

  private space(name: string): ResolvedSpace<D> {
    const s = this.spaces.find((x) => x.name === name);
    if (!s) throw new SearchError('invalid_request', `no vector space named ${name}`);
    return s;
  }

  private vectorId(d: Doc): string {
    const id = docId(this.resolved, d);
    if (byteLength(id) > VECTORIZE_LIMITS.idBytes)
      throw new SearchError('invalid_request', `document id ${id.slice(0, 80)} is over 64 bytes (Vectorize id limit)`);
    return id;
  }

  private record(id: string, d: Doc, values: number[]): VectorRecord {
    const r: VectorRecord = { id, values };
    const md = vectorMetadata(d, this.metadata);
    if (Object.keys(md).length) r.metadata = md;
    const t = this.o.tenant;
    if (t && (t.mode ?? 'filter') === 'namespace') {
      const ns = d[t.field];
      if (ns === undefined || ns === null || typeof ns === 'object')
        throw new SearchError('invalid_request', `document ${id} has no ${t.field} (the tenant namespace)`);
      if (byteLength(String(ns)) > VECTORIZE_LIMITS.namespaceBytes)
        throw new SearchError(
          'invalid_request',
          `document ${id}: ${t.field} over 64 bytes (Vectorize namespace limit)`,
        );
      r.namespace = String(ns);
    } else if (t && (d[t.field] === undefined || d[t.field] === null))
      throw new SearchError('invalid_request', `document ${id} has no ${t.field} (the tenant)`);
    return r;
  }

  /** Decides per space which vectors to upsert / delete, embedding texts in batches. No side effects. */
  private async planVectors(docs: readonly D[], spaces: readonly ResolvedSpace<D>[], isUpsert: boolean) {
    const plan: Array<{ s: ResolvedSpace<D>; upsert: VectorRecord[]; del: string[]; embedded: number }> = [];
    for (const s of spaces) {
      const p = { s, upsert: [] as VectorRecord[], del: [] as string[], embedded: 0 };
      const toEmbed: Array<{ id: string; d: D; text: string }> = [];
      for (const d of docs) {
        const id = this.vectorId(d);
        const supplied = s.vectorField ? d[s.vectorField] : undefined;
        if (supplied !== undefined && supplied !== null) {
          p.upsert.push(this.record(id, d, checkVector(s, supplied, `${id}.${s.vectorField}`)));
          continue;
        }
        if (s.text) {
          const text = s.text(d).trim();
          if (text) toEmbed.push({ id, d, text });
          else p.del.push(id);
        } else if (isUpsert && s.onMissing === 'delete') p.del.push(id);
      }
      if (toEmbed.length) {
        const vecs = await s.embedder!.embed(
          toEmbed.map((x) => x.text),
          'document',
        );
        toEmbed.forEach((x, i) =>
          p.upsert.push(this.record(x.id, x.d, checkVector(s, vecs[i], `embedding of ${x.id}`))),
        );
        p.embedded = toEmbed.length;
      }
      plan.push(p);
    }
    return plan;
  }

  private async applyPlan(plan: Awaited<ReturnType<HybridIndex<D>['planVectors']>>) {
    const out: Record<string, SpaceWriteResult> = {};
    for (const p of plan) {
      const r = (out[p.s.name] = emptyResult());
      r.embedded = p.embedded;
      for (let i = 0; i < p.upsert.length; i += this.batch) {
        const chunk = p.upsert.slice(i, i + this.batch);
        pushMutation(r, await p.s.store.upsert(chunk));
        r.upserted += chunk.length;
      }
      for (let i = 0; i < p.del.length; i += this.batch) {
        const chunk = p.del.slice(i, i + this.batch);
        pushMutation(r, await p.s.store.deleteByIds(chunk));
        r.deleted += chunk.length;
      }
    }
    return out;
  }

  // ------------------------------------------------------------------------------------------------- search ----

  async search(req: HybridSearchRequest = {}): Promise<HybridResponse<D>> {
    const t0 = now();
    const h: HybridRequestOptions = req.hybrid === false ? { mode: 'keyword' } : (req.hybrid ?? {});
    const filters = normalizeFilters(this.resolved, req.filters); // validates like the keyword index would
    const tenant = this.tenantOf(req);
    const mode: HybridMode = h.mode ?? this.o.defaultMode ?? 'hybrid';
    if (!['hybrid', 'keyword', 'vector'].includes(mode))
      throw new SearchError('invalid_request', `unknown hybrid mode ${mode}`);
    const k = h.k ?? this.o.fusion?.k ?? 60;
    const weights: Record<string, number> = { keyword: this.o.fusion?.keywordWeight ?? 1 };
    for (const s of this.spaces) weights[s.name] = s.weight ?? 1;
    for (const [n, w] of Object.entries(h.weights ?? {})) {
      if (!(n in weights)) throw new SearchError('invalid_request', `unknown hybrid weight ${n}`);
      if (typeof w !== 'number' || !(w >= 0))
        throw new SearchError('invalid_request', `hybrid weight ${n} must be ≥ 0`);
      weights[n] = w;
    }
    for (const n of Object.keys(h.vectors ?? {})) this.space(n);
    const q = (req.q ?? '').trim();
    const active = this.spaces.filter((s) => weights[s.name]! > 0 && (h.vectors?.[s.name] || (s.embedder && q)));
    const { limit, offset } = paging(req);

    const base = (reason?: string): HybridMeta => ({
      mode: 'keyword',
      ...(reason ? { reason } : {}),
      k,
      weights,
      candidates: 0,
      fused: 0,
      spaces: {},
      approximate: false,
      cursorStable: true,
    });
    const keywordOnly = async (reason?: string): Promise<HybridResponse<D>> => {
      const { hybrid: _h, ...rest } = req;
      const res = await this.keyword.search(rest);
      return { ...res, meta: { ...(res.meta ?? {}), hybrid: base(reason) } } as HybridResponse<D>;
    };
    if (mode === 'keyword') return keywordOnly();
    if (req.sort?.length) return keywordOnly('sort');
    if (req.near) return keywordOnly('near');
    if (!active.length) {
      if (mode === 'vector')
        throw new SearchError('invalid_request', 'vector mode needs a query text or query vectors');
      return keywordOnly(q ? 'no vector space' : 'empty query');
    }

    // Cursor = offset into the fused list, bound to the query and the fusion options.
    const key = hash53(
      queryKey(req) +
        JSON.stringify([mode, k, weights, h.fallbackWeight, h.candidates, h.minScore, Object.keys(h.vectors ?? {})]),
    ).toString(36);
    const start = req.cursor ? Math.max(0, Number(decodeCursor<{ o: number }>(key, req.cursor).o) || 0) : offset;
    const need = start + limit;
    const candidates = Math.max(1, Math.floor(h.candidates ?? this.o.fusion?.candidates ?? DEFAULT_CANDIDATES));
    const kwLimit = Math.min(MAX_KEYWORD_CANDIDATES, Math.max(candidates, need));
    const topK = Math.min(VECTORIZE_LIMITS.topK, Math.max(candidates, need));
    const facetFields = checkFacets(this.resolved, req.facets);

    // Keyword and every vector space in parallel.
    const tk = now();
    const kwP =
      mode === 'vector'
        ? Promise.resolve(null)
        : (() => {
            const { hybrid: _h, cursor: _c, page: _p, ...rest } = req;
            return this.keyword
              .search({ ...rest, page: 1, limit: kwLimit, hitCursors: false })
              .then((r) => ({ r, ms: now() - tk }));
          })();
    const vecP = active.map((s) => this.queryVectors(s, q, h, req.filters, tenant, topK));
    const [kwR, ...vecR] = await Promise.all([kwP, ...vecP]);
    const kw = kwR?.r ?? null;

    // Fuse. Partial-match (OR) keyword results are weak evidence: scale their weight.
    // (Not when the vector side returned nothing: the keyword matches are then all there is.)
    const fallback = kw?.meta?.fallback === true && vecR.some((v) => v.matches.length > 0);
    if (fallback)
      weights.keyword =
        weights.keyword! * (h.fallbackWeight ?? this.o.fusion?.fallbackWeight ?? DEFAULT_FALLBACK_WEIGHT);
    const lists: RankedList[] = [];
    if (kw) lists.push({ name: 'keyword', ids: kw.hits.map((x) => x.id), weight: weights.keyword });
    for (const v of vecR) lists.push({ name: v.space, ids: v.matches.map((m) => m.id), weight: weights[v.space] });
    const fused = weightedRrf(lists, k);

    // Vector-only candidates: fetch from the keyword index (source of truth) and check filters + tenant.
    const kwHits = new Map((kw?.hits ?? []).map((x) => [x.id, x]));
    const vectorOnly = fused.filter((f) => !kwHits.has(f.id)).map((f) => f.id);
    const docs = new Map<string, D>();
    const checks = filters.filter((f) => this.checkable(f.field));
    for (let i = 0; i < vectorOnly.length; i += 1000)
      for (const d of await this.keyword.get(vectorOnly.slice(i, i + 1000))) {
        const id = docId(this.resolved, d);
        if (matchesFilters(d, checks) && (!tenant || valuesOf(d[tenant.field]).includes(tenant.value))) docs.set(id, d);
      }
    const valid = fused.filter((f) => kwHits.has(f.id) || docs.has(f.id));
    for (const v of vecR) {
      const ids = new Set(valid.map((x) => x.id));
      v.meta.dropped = v.matches.filter((m) => !ids.has(m.id)).length;
    }

    const pages = Math.max(1, Math.ceil(valid.length / limit));
    const from = req.cursor ? start : Math.min(start, (pages - 1) * limit);
    const pageItems = valid.slice(from, from + limit);
    const vecScores = new Map<string, Record<string, number>>();
    for (const v of vecR)
      for (const m of v.matches) (vecScores.get(m.id) ?? vecScores.set(m.id, {}).get(m.id)!)[v.space] = m.score;
    const hits: HybridHit<D>[] = pageItems.map((f) => {
      const kh = kwHits.get(f.id);
      const hit: HybridHit<D> = kh
        ? { ...kh, score: f.score }
        : {
            id: f.id,
            score: f.score,
            ...(req.fields?.length === 0 ? {} : { doc: project(docs.get(f.id), req.fields) }),
          };
      delete hit.cursor;
      if (h.explain) {
        const e: HitExplanation = { ranks: f.ranks };
        const vs = vecScores.get(f.id);
        if (vs) e.vectorScores = vs;
        hit.hybrid = e;
      }
      return hit;
    });

    const vectorOnlyValid = valid.length - valid.filter((f) => kwHits.has(f.id)).length;
    let facets: Record<string, Record<string, number>> = kw?.facets ?? {};
    if (!kw && facetFields.length)
      facets = this.candidateFacets(
        valid.map((f) => docs.get(f.id)!),
        facetFields,
        req.facetLimit,
      );
    const meta: HybridMeta = {
      mode,
      k,
      weights,
      candidates: topK,
      fused: valid.length,
      ...(fallback ? { keywordFallback: true } : {}),
      ...(kw ? { keyword: { hits: kw.hits.length, total: kw.total, ms: round(kwR!.ms) } } : {}),
      spaces: Object.fromEntries(vecR.map((v) => [v.space, v.meta])),
      approximate: true,
      cursorStable: false,
    };
    const next = from + limit < valid.length ? encodeCursor(key, { o: from + limit }) : null;
    const res: SearchResponse<D> = {
      hits,
      facets,
      total: (kw ? kw.total : 0) + vectorOnlyValid,
      totalExact: !!kw && kw.totalExact && vectorOnlyValid === 0,
      facetsExact: !!kw && kw.facetsExact,
      page: req.cursor ? 0 : Math.floor(from / limit) + 1,
      pages,
      limit,
      cursor: next,
      took: round(now() - t0),
      version: this.keyword.version,
      ...(kw?.suggestion ? { suggestion: kw.suggestion } : {}),
      ...(kw?.partial || vecR.some((v) => v.meta.error) ? { partial: true } : {}),
      meta: { ...(kw?.meta ?? {}), hybrid: meta },
    };
    return res as HybridResponse<D>;
  }

  /** Embeds (or takes) the query vector of one space and queries its store. Errors degrade to no matches. */
  private async queryVectors(
    s: ResolvedSpace<D>,
    q: string,
    h: HybridRequestOptions,
    filters: HybridSearchRequest['filters'],
    tenant: { field: string; value: string; mode: 'filter' | 'namespace' } | null,
    topK: number,
  ) {
    const t0 = now();
    const tr = translateFilters(filters, this.metadata, tenant ?? undefined);
    const meta: SpaceMeta = { hits: 0, ms: 0, pushed: tr.pushed, postFiltered: tr.post, dropped: 0 };
    if (tr.namespace !== undefined) meta.namespace = tr.namespace;
    let matches: Array<{ id: string; score: number }> = [];
    try {
      let vec = h.vectors?.[s.name];
      if (vec) meta.supplied = true;
      else {
        const cached = (s.embedder as { isCached?: (t: string) => boolean }).isCached?.(q);
        const te = now();
        [vec] = await s.embedder!.embed([q], 'query');
        meta.embedMs = cached ? 0 : round(now() - te);
        if (cached) meta.cached = true;
      }
      const v = checkVector(s, vec, `query vector for ${s.name}`);
      const r = await s.store.query(v, {
        topK,
        returnMetadata: 'none',
        returnValues: false,
        ...(tr.filter ? { filter: tr.filter } : {}),
        ...(tr.namespace !== undefined ? { namespace: tr.namespace } : {}),
      });
      const min = h.minScore?.[s.name] ?? s.minScore;
      matches = r.matches.filter((m) => min === undefined || m.score >= min).map((m) => ({ id: m.id, score: m.score }));
    } catch (e) {
      if (e instanceof SearchError && e.code === 'invalid_request') throw e;
      meta.error = e instanceof Error ? e.message : String(e);
    }
    meta.hits = matches.length;
    meta.ms = round(now() - t0);
    return { space: s.name, matches, meta };
  }

  private tenantOf(req: HybridSearchRequest): { field: string; value: string; mode: 'filter' | 'namespace' } | null {
    const t = this.o.tenant;
    if (!t) return null;
    const v = req.filters?.[t.field];
    const one = Array.isArray(v) && v.length === 1 ? v[0] : v;
    if (typeof one !== 'string' && typeof one !== 'number')
      throw new SearchError(
        'invalid_request',
        `filters.${t.field} is required: one ${t.field} value per search (tenant)`,
      );
    return { field: t.field, value: String(one), mode: t.mode ?? 'filter' };
  }

  /** A filter can be re-checked on a fetched document when its field is stored. */
  private checkable(field: string): boolean {
    return !this.resolved.stored || this.resolved.stored.includes(field);
  }

  private candidateFacets(docs: D[], fields: string[], limit = 30): Record<string, Record<string, number>> {
    const out: Record<string, Record<string, number>> = {};
    for (const f of fields) {
      const counts = new Map<string, number>();
      for (const d of docs) for (const v of valuesOf(d[f])) counts.set(v, (counts.get(v) ?? 0) + 1);
      out[f] = topValues(counts, limit);
    }
    return out;
  }
}

/** The text a space embeds for a document. */
function textGetter<D extends Doc>(embed: VectorSpace<D>['embed'], textFields: readonly string[]): (d: D) => string {
  if (typeof embed === 'function') return (d) => embed(d) ?? '';
  const fields = embed ?? textFields;
  return (d) =>
    fields
      .map((f) => {
        const v = d[f];
        return Array.isArray(v) ? v.map(textOf).filter(Boolean).join(', ') : textOf(v);
      })
      .map((t) => t.trim())
      .filter(Boolean)
      .join('. ');
}

function checkVector(s: { name: string; dims: number }, v: unknown, what: string): number[] {
  const arr = v instanceof Float32Array || v instanceof Float64Array ? [...v] : v;
  if (!Array.isArray(arr) || arr.length !== s.dims || !arr.every((x) => typeof x === 'number' && Number.isFinite(x)))
    throw new SearchError(
      'invalid_request',
      `${what}: expected ${s.dims} finite numbers for space ${s.name}, got ${Array.isArray(arr) ? `${arr.length} values` : typeof v}`,
    );
  return arr as number[];
}

function strip<D extends Doc>(d: D, fields: readonly string[]): D {
  if (!fields.some((f) => f in d)) return d;
  const c: Doc = { ...d };
  for (const f of fields) delete c[f];
  return c as D;
}

const emptyResult = (): SpaceWriteResult => ({ upserted: 0, deleted: 0, embedded: 0, mutationIds: [] });

function pushMutation(r: SpaceWriteResult, res: unknown): void {
  const id = (res as { mutationId?: unknown } | null)?.mutationId;
  if (typeof id === 'string') r.mutationIds.push(id);
}

const round = (x: number) => Math.round(x * 1e4) / 1e4;
