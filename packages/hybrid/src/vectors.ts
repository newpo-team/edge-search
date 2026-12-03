/**
 * The vector side: translating edge-search filters into Vectorize metadata filters, building vector metadata from
 * documents, Vectorize limits, and an exact in-memory {@link VectorStore} for tests and local development.
 *
 * @module
 */
import { SearchError, type FilterCondition, type Scalar } from '@edge-search/core';
import type {
  MetadataType,
  MetadataValue,
  VectorFilter,
  VectorFilterOp,
  VectorMatch,
  VectorQueryOptions,
  VectorRecord,
  VectorStore,
} from './types.js';

/** Vectorize (V2) limits used by the hybrid index (developers.cloudflare.com/vectorize/platform/limits/). */
export const VECTORIZE_LIMITS = {
  /** topK with returnValues / returnMetadata 'all' (50) and without (100). */
  topK: 100,
  topKWithMetadata: 50,
  /** Vectors per upsert / insert from a Worker binding. */
  batch: 1000,
  /** Vector ids and namespace names, in bytes. */
  idBytes: 64,
  namespaceBytes: 64,
  /** Metadata indexes per Vectorize index. */
  metadataIndexes: 10,
  /** Bytes of a string value a metadata index covers. */
  indexedStringBytes: 64,
  /** Compact JSON size of a query filter (must be under). */
  filterBytes: 2048,
  dimensions: 1536,
} as const;

const enc = new TextEncoder();
export const byteLength = (s: string): number => enc.encode(s).length;

/** Converts a filter value to the metadata field's type; throws on values that can't be converted. */
export function coerce(field: string, type: MetadataType, v: unknown): MetadataValue {
  if (type === 'string') {
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return String(v);
  } else if (type === 'number') {
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
    if (Number.isFinite(n)) return n;
  } else if (typeof v === 'boolean') return v;
  else if (v === 'true' || v === 'false') return v === 'true';
  throw new SearchError('invalid_request', `metadata field ${field}: ${JSON.stringify(v)} is not a ${type}`);
}

/** The metadata of a document's vector: the mirrored fields (scalars only; missing values are left out). */
export function vectorMetadata(
  doc: Record<string, unknown>,
  types: Record<string, MetadataType>,
): Record<string, MetadataValue> {
  const out: Record<string, MetadataValue> = {};
  for (const [field, type] of Object.entries(types)) {
    let v = doc[field];
    if (Array.isArray(v)) {
      if (v.length > 1)
        throw new SearchError(
          'invalid_request',
          `metadata field ${field} holds several values; Vectorize filters scalars only — leave it out of \`metadata\` (it is then filtered after the vector query)`,
        );
      v = v[0];
    }
    if (v === undefined || v === null) continue;
    out[field] = coerce(field, type, v);
  }
  return out;
}

export interface TranslatedFilter {
  filter?: VectorFilter;
  namespace?: string;
  /** Fields filtered inside the vector query. */
  pushed: string[];
  /** Fields that must be checked on the candidates afterwards. */
  post: string[];
}

const RANGE_OPS: Record<string, VectorFilterOp> = { gt: '$gt', gte: '$gte', lt: '$lt', lte: '$lte' };

/**
 * Translates request filters into a Vectorize metadata filter over the mirrored `types`. Conditions that can't be
 * expressed (fields not mirrored, "has all of several values", oversized filters) are returned in `post`.
 * The tenant goes into the namespace (`tenantMode: 'namespace'`) or into the filter.
 */
export function translateFilters(
  filters: Record<string, FilterCondition | null | undefined> | undefined,
  types: Record<string, MetadataType>,
  tenant?: { field: string; mode: 'filter' | 'namespace'; value: string },
): TranslatedFilter {
  const filter: VectorFilter = {};
  const pushed: string[] = [];
  const post: string[] = [];
  let namespace: string | undefined;
  for (const [field, cond] of Object.entries(filters ?? {})) {
    if (cond === undefined || cond === null) continue;
    if (tenant && field === tenant.field) {
      if (tenant.mode === 'namespace') namespace = tenant.value;
      else filter[field] = { $eq: tenant.value };
      pushed.push(field);
      continue;
    }
    const type = types[field];
    const f = type ? translateOne(field, type, cond) : undefined;
    if (f) {
      filter[field] = f;
      pushed.push(field);
    } else post.push(field);
  }
  // Oversized filter: keep the tenant, check the rest afterwards.
  if (JSON.stringify(filter).length >= VECTORIZE_LIMITS.filterBytes) {
    for (const k of Object.keys(filter)) {
      if (tenant && k === tenant.field) continue;
      delete filter[k];
      pushed.splice(pushed.indexOf(k), 1);
      post.push(k);
    }
  }
  return { filter: Object.keys(filter).length ? filter : undefined, namespace, pushed, post };
}

function translateOne(field: string, type: MetadataType, cond: FilterCondition): VectorFilter[string] | undefined {
  const c = (v: unknown) => coerce(field, type, v);
  if (Array.isArray(cond)) return cond.length === 1 ? { $eq: c(cond[0]) } : undefined; // has-all of several: post
  if (typeof cond !== 'object') return { $eq: c(cond) };
  const o = cond as Record<string, unknown>;
  if ('any' in o) return (o.any as Scalar[]).length ? { $in: (o.any as Scalar[]).map(c) } : undefined;
  if ('all' in o) return (o.all as Scalar[]).length === 1 ? { $eq: c((o.all as Scalar[])[0]) } : undefined;
  if ('not' in o) return (o.not as Scalar[]).length ? { $nin: (o.not as Scalar[]).map(c) } : undefined;
  const r: Partial<Record<VectorFilterOp, MetadataValue>> = {};
  for (const [k, op] of Object.entries(RANGE_OPS)) if (o[k] !== undefined) r[op] = c(o[k]);
  return Object.keys(r).length ? r : undefined;
}

// ------------------------------------------------------------------------------------------- memory store ----

export interface MemoryVectorStoreOptions {
  dimensions: number;
  metric?: 'cosine' | 'euclidean' | 'dot-product';
  /**
   * Metadata indexes (property → type), as created with `wrangler vectorize create-metadata-index`. When given,
   * filtering on another property throws (Vectorize would silently match nothing), and — as on Vectorize — vectors
   * written before an index existed are not filterable by it until re-upserted.
   */
  metadataIndexes?: Record<string, MetadataType>;
  /** Hold writes until `flush()`, like Vectorize's asynchronous mutations (default: apply immediately). */
  async?: boolean;
}

interface Stored {
  values: Float32Array;
  namespace?: string;
  metadata?: Record<string, MetadataValue>;
  /** Metadata properties indexed when the vector was written. */
  indexed: Set<string>;
}

type Mutation = { kind: 'upsert'; vectors: VectorRecord[] } | { kind: 'delete'; ids: string[] };

/**
 * An exact (brute-force) vector store with Vectorize's semantics: namespaces, metadata filters with the same
 * operators, the topK / batch / id-length limits and optionally asynchronous mutations. For tests and local
 * development; fine for a few thousand vectors.
 */
export class MemoryVectorStore implements VectorStore {
  readonly vectors = new Map<string, Stored>();
  private pending: Array<{ id: string; m: Mutation }> = [];
  private seq = 0;
  readonly metadataIndexes: Map<string, MetadataType>;
  /** Calls by kind (tests assert batching). */
  readonly calls = { query: 0, upsert: 0, delete: 0, get: 0 };

  constructor(readonly options: MemoryVectorStoreOptions) {
    this.metadataIndexes = new Map(Object.entries(options.metadataIndexes ?? {}));
  }

  /** Adds a metadata index (affects vectors written afterwards, as on Vectorize). */
  createMetadataIndex(property: string, type: MetadataType): void {
    this.metadataIndexes.set(property, type);
  }

  async upsert(vectors: VectorRecord[]): Promise<{ mutationId: string; count: number }> {
    this.calls.upsert++;
    if (vectors.length > VECTORIZE_LIMITS.batch)
      throw new Error(`VECTOR_UPSERT_ERROR: at most ${VECTORIZE_LIMITS.batch} vectors per call`);
    for (const v of vectors) {
      if (byteLength(v.id) > VECTORIZE_LIMITS.idBytes) throw new Error(`vector id over 64 bytes: ${v.id}`);
      if (v.namespace !== undefined && byteLength(v.namespace) > VECTORIZE_LIMITS.namespaceBytes)
        throw new Error('namespace over 64 bytes');
      if (v.values.length !== this.options.dimensions)
        throw new Error(`vector ${v.id} has ${v.values.length} dimensions, index has ${this.options.dimensions}`);
    }
    return this.mutate(
      { kind: 'upsert', vectors: vectors.map((v) => ({ ...v, values: Float32Array.from(v.values) })) },
      vectors.length,
    );
  }

  async deleteByIds(ids: string[]): Promise<{ mutationId: string; count: number }> {
    this.calls.delete++;
    return this.mutate({ kind: 'delete', ids: [...ids] }, ids.length);
  }

  private mutate(m: Mutation, count: number): { mutationId: string; count: number } {
    const id = `m${++this.seq}`;
    if (this.options.async) this.pending.push({ id, m });
    else this.apply(m);
    return { mutationId: id, count };
  }

  private apply(m: Mutation): void {
    if (m.kind === 'delete') for (const id of m.ids) this.vectors.delete(id);
    else
      for (const v of m.vectors)
        this.vectors.set(v.id, {
          values: v.values as Float32Array,
          namespace: v.namespace,
          metadata: v.metadata,
          indexed: new Set(this.metadataIndexes.keys()),
        });
  }

  /** Applies pending asynchronous mutations (up to and including `mutationId`, or all). */
  flush(mutationId?: string): void {
    while (this.pending.length) {
      const p = this.pending.shift()!;
      this.apply(p.m);
      if (p.id === mutationId) break;
    }
  }

  get pendingMutations(): number {
    return this.pending.length;
  }

  async getByIds(ids: string[]): Promise<VectorRecord[]> {
    this.calls.get++;
    return ids.flatMap((id) => {
      const s = this.vectors.get(id);
      return s ? [{ id, values: [...s.values], namespace: s.namespace, metadata: s.metadata }] : [];
    });
  }

  async describe(): Promise<{ vectorCount: number; dimensions: number; processedUpToMutation: string }> {
    return {
      vectorCount: this.vectors.size,
      dimensions: this.options.dimensions,
      processedUpToMutation: `m${this.seq - this.pending.length}`,
    };
  }

  async query(
    vector: number[] | Float32Array | Float64Array,
    o: VectorQueryOptions = {},
  ): Promise<{ matches: VectorMatch[]; count: number }> {
    this.calls.query++;
    const topK = o.topK ?? 5;
    const heavy = o.returnValues || o.returnMetadata === true || o.returnMetadata === 'all';
    const max = heavy ? VECTORIZE_LIMITS.topKWithMetadata : VECTORIZE_LIMITS.topK;
    if (topK > max) throw new Error(`VECTOR_QUERY_ERROR: topK ${topK} over the limit of ${max}`);
    if (vector.length !== this.options.dimensions)
      throw new Error(`query vector has ${vector.length} dimensions, index has ${this.options.dimensions}`);
    if (o.filter && this.options.metadataIndexes)
      for (const k of Object.keys(o.filter))
        if (!this.metadataIndexes.has(k)) throw new Error(`no metadata index on ${k}: create it before filtering`);
    if (o.filter && JSON.stringify(o.filter).length >= VECTORIZE_LIMITS.filterBytes)
      throw new Error('filter too large');
    const q = Float32Array.from(vector);
    const scored: VectorMatch[] = [];
    for (const [id, s] of this.vectors) {
      if ((o.namespace ?? undefined) !== undefined && s.namespace !== o.namespace) continue;
      if (o.filter && !matchesVectorFilter(s, o.filter, !!this.options.metadataIndexes)) continue;
      const m: VectorMatch = { id, score: similarity(this.options.metric ?? 'cosine', q, s.values) };
      if (s.namespace !== undefined) m.namespace = s.namespace;
      if (o.returnValues) m.values = [...s.values];
      if (o.returnMetadata && o.returnMetadata !== 'none' && s.metadata) m.metadata = { ...s.metadata };
      scored.push(m);
    }
    const euclid = this.options.metric === 'euclidean';
    scored.sort((a, b) => (euclid ? a.score - b.score : b.score - a.score) || (a.id < b.id ? -1 : 1));
    return { matches: scored.slice(0, topK), count: Math.min(topK, scored.length) };
  }
}

function similarity(metric: string, a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  let d2 = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
    d2 += (a[i]! - b[i]!) ** 2;
  }
  if (metric === 'euclidean') return Math.sqrt(d2);
  if (metric === 'dot-product') return dot;
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/** Evaluates a Vectorize filter on a stored vector (strings compared on their first 64 bytes, like Vectorize). */
function matchesVectorFilter(s: Stored, filter: VectorFilter, strictIndexes: boolean): boolean {
  for (const [field, cond] of Object.entries(filter)) {
    if (strictIndexes && !s.indexed.has(field)) return false;
    const raw = s.metadata?.[field];
    const v = typeof raw === 'string' ? truncate(raw) : raw;
    const ops: Partial<Record<VectorFilterOp, unknown>> =
      cond !== null && typeof cond === 'object' && !Array.isArray(cond) ? cond : { $eq: cond };
    for (const [op, x] of Object.entries(ops) as [VectorFilterOp, unknown][]) {
      const t = (y: unknown) => (typeof y === 'string' ? truncate(y) : y);
      if (op === '$eq' && v !== t(x)) return false;
      if (op === '$ne' && v === t(x)) return false;
      if (op === '$in' && !(x as unknown[]).map(t).includes(v)) return false;
      if (op === '$nin' && (x as unknown[]).map(t).includes(v)) return false;
      if (op === '$lt' || op === '$lte' || op === '$gt' || op === '$gte') {
        if (v === undefined || typeof v !== typeof x) return false;
        const c = (v as number | string) < (x as number | string) ? -1 : v === x ? 0 : 1;
        if (op === '$lt' && !(c < 0)) return false;
        if (op === '$lte' && !(c <= 0)) return false;
        if (op === '$gt' && !(c > 0)) return false;
        if (op === '$gte' && !(c >= 0)) return false;
      }
    }
  }
  return true;
}

function truncate(s: string): string {
  const b = enc.encode(s);
  if (b.length <= VECTORIZE_LIMITS.indexedStringBytes) return s;
  let n = VECTORIZE_LIMITS.indexedStringBytes;
  while (n > 0 && (b[n]! & 0xc0) === 0x80) n--; // cut on a character boundary
  return new TextDecoder().decode(b.subarray(0, n));
}
