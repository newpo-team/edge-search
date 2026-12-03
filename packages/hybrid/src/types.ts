/**
 * Types of the hybrid add-on: vector stores (the slice of a Vectorize binding it uses), embedders, vector spaces and
 * the hybrid options of a search request.
 *
 * @module
 */
import type { Doc, SearchIndex, SearchRequest, SearchResponse, SearchHit, WriteResult } from '@edge-search/core';

/** A metadata value Vectorize can index and filter on. */
export type MetadataValue = string | number | boolean;

/** Type of a metadata field mirrored to the vector store (also the `--type` of its Vectorize metadata index). */
export type MetadataType = 'string' | 'number' | 'boolean';

/** A Vectorize metadata filter (`{ field: value | { $eq | $ne | $lt | $lte | $gt | $gte: v } | { $in | $nin: v[] } }`). */
export type VectorFilter = Record<
  string,
  MetadataValue | Partial<Record<VectorFilterOp, MetadataValue | MetadataValue[]>>
>;
export type VectorFilterOp = '$eq' | '$ne' | '$in' | '$nin' | '$lt' | '$lte' | '$gt' | '$gte';

export interface VectorRecord {
  id: string;
  values: number[] | Float32Array | Float64Array;
  namespace?: string;
  metadata?: Record<string, MetadataValue>;
}

export interface VectorQueryOptions {
  topK?: number;
  namespace?: string;
  returnValues?: boolean;
  returnMetadata?: boolean | 'all' | 'indexed' | 'none';
  filter?: VectorFilter;
}

export interface VectorMatch {
  id: string;
  score: number;
  values?: number[] | Float32Array | Float64Array;
  metadata?: Record<string, unknown>;
  namespace?: string;
}

/**
 * The slice of a Cloudflare Vectorize binding (`VectorizeIndex`, V2) the hybrid index uses. A Vectorize binding
 * satisfies it; {@link MemoryVectorStore} is an exact in-memory implementation for tests and local development
 * (Vectorize has no local simulation).
 */
export interface VectorStore {
  query(
    vector: number[] | Float32Array | Float64Array,
    options?: VectorQueryOptions,
  ): Promise<{ matches: VectorMatch[]; count?: number }>;
  upsert(vectors: VectorRecord[]): Promise<{ mutationId?: string } | unknown>;
  deleteByIds(ids: string[]): Promise<{ mutationId?: string } | unknown>;
  getByIds?(ids: string[]): Promise<VectorRecord[] | unknown[]>;
  describe?(): Promise<unknown>;
}

/** Turns text into vectors. Documents and queries may be embedded differently (instruction prefixes). */
export interface Embedder {
  /** Model id (part of the query-embedding cache key). */
  readonly model: string;
  /** Output dimensions. */
  readonly dimensions: number;
  /** One vector per text, same order. */
  embed(texts: readonly string[], kind: 'query' | 'document'): Promise<number[][]>;
}

/**
 * One vector index fused with the keyword results: typically `text` (embeddings of the document's text, computed by
 * an {@link Embedder}) and optionally spaces of vectors you compute elsewhere (multimodal frame embeddings, …).
 */
export interface VectorSpace<D extends Doc = Doc> {
  /** Name used in weights, supplied query vectors and response meta (`[a-z][a-z0-9_]*`, not `keyword`). */
  name: string;
  /** The Vectorize binding (or any {@link VectorStore}). One store per space: dimensions are fixed per index. */
  store: VectorStore;
  /** Embeds document text on write and the query text on search. Without one, vectors must be supplied. */
  embedder?: Embedder;
  /**
   * The text to embed: field names (joined with `. `, arrays joined with `, `) or a function. Default: the schema's
   * text fields in declaration order. Empty text = no vector (an existing one is deleted).
   */
  embed?: readonly string[] | ((doc: D) => string | null | undefined);
  /**
   * Document field carrying a vector you computed (bring your own vectors). It takes precedence over the embedder,
   * is validated against `dimensions` and is never stored in the keyword index.
   */
  vectorField?: string;
  /** Expected dimensions (default: the embedder's). Checked on every write and query. */
  dimensions?: number;
  /** Fusion weight (default 1). 0 disables the space at query time. */
  weight?: number;
  /** Drop matches scoring below this (cosine similarity for cosine indexes). Default: keep all. */
  minScore?: number;
  /**
   * When an upserted document has no supplied vector for this space (and the space has no embedder): `'keep'` the
   * vector already stored (default — vectors often arrive later through `setVectors`) or `'delete'` it.
   */
  onMissing?: 'keep' | 'delete';
}

/** How searches are scoped to one tenant (user, workspace, …). */
export interface TenantOptions {
  /** A filterable field holding the tenant id. Every search must filter it to exactly one value. */
  field: string;
  /**
   * `'filter'` (default): the tenant is a Vectorize metadata field (index it as a string) and every vector query
   * carries `{ field: { $eq: tenant } }` — no limit on the number of tenants.
   * `'namespace'`: the tenant is the vector's Vectorize namespace (≤ 50,000 namespaces per index on Workers Paid,
   * names ≤ 64 bytes) — no metadata index needed.
   */
  mode?: 'filter' | 'namespace';
}

export interface FusionOptions {
  /** RRF constant k: score = Σ weight / (k + rank). Default 60. */
  k?: number;
  /** Weight of the keyword list (default 1). Vector spaces carry their own `weight`. */
  keywordWeight?: number;
  /**
   * Multiplies the keyword weight when no document matched every query word and the keyword index fell back to
   * partial (OR) matches (`meta.fallback`) — weak lexical evidence, typical of natural-language queries. Default 0.25 (0 = ignore keyword results then; see docs/hybrid.md).
   */
  fallbackWeight?: number;
  /**
   * Candidates fetched from each side (default 50). Hybrid results can be paged up to this depth (at least the
   * requested page end; vector side capped at 100, Vectorize's topK limit).
   */
  candidates?: number;
}

export interface HybridIndexOptions<D extends Doc = Doc> {
  /** The keyword index (any backend). It is the source of truth: it stores the documents. */
  keyword: SearchIndex<D>;
  /** Vector spaces (at least one). */
  spaces: readonly VectorSpace<D>[];
  /** Scope every search to one tenant (recommended for per-user data). */
  tenant?: TenantOptions;
  /**
   * Fields mirrored into vector metadata so filters on them run inside the vector query (pre-filtering). Each needs a
   * Vectorize metadata index of that type, created BEFORE vectors are written (`requiredMetadataIndexes()`).
   * Values must be scalars. Filters on other fields are applied to the vector candidates after the query.
   */
  metadata?: Record<string, MetadataType>;
  fusion?: FusionOptions;
  /** Mode used when a request doesn't say (default `'hybrid'`). */
  defaultMode?: HybridMode;
  /** Vectors per upsert / delete call (default 1000, the Workers binding limit). */
  vectorBatch?: number;
}

export type HybridMode = 'hybrid' | 'keyword' | 'vector';

/** Per-request hybrid options (`SearchRequest.hybrid`). JSON-safe, so they travel over HTTP and RPC. */
export interface HybridRequestOptions {
  /** `'hybrid'` (default), `'keyword'` (plain keyword search) or `'vector'` (vector spaces only, no facets). */
  mode?: HybridMode;
  /** Weights by list name: `keyword` and space names. Overrides the configured ones. */
  weights?: Record<string, number>;
  /** RRF constant (default: the configured one). */
  k?: number;
  /** Keyword weight multiplier for partial-match fallbacks (default: the configured one). */
  fallbackWeight?: number;
  /** Candidates per side (default: the configured one). */
  candidates?: number;
  /** Query vectors you computed, by space name (bring your own; required for spaces without an embedder). */
  vectors?: Record<string, number[]>;
  /** Minimum vector score by space name (overrides the space's `minScore`). */
  minScore?: Record<string, number>;
  /** Attach `hit.hybrid` (rank and score per list) to every hit. */
  explain?: boolean;
}

export interface HybridSearchRequest extends SearchRequest {
  /** Hybrid options, or `false` for a plain keyword search. */
  hybrid?: HybridRequestOptions | false;
}

/** Where a hit came from (with `hybrid.explain`). */
export interface HitExplanation {
  /** 1-based rank per list (`keyword`, space names) that returned the hit. */
  ranks: Record<string, number>;
  /** Vector similarity per space. */
  vectorScores?: Record<string, number>;
}

export interface HybridHit<D extends Doc = Doc> extends SearchHit<D> {
  hybrid?: HitExplanation;
}

export interface SpaceMeta {
  /** Matches returned by the vector store (after `minScore`). */
  hits: number;
  ms: number;
  /** Time spent embedding the query (0 when cached or supplied). */
  embedMs?: number;
  /** The query vector came from the per-isolate cache. */
  cached?: boolean;
  /** The query vector was supplied in the request. */
  supplied?: boolean;
  namespace?: string;
  /** Filters applied inside the vector query. */
  pushed: string[];
  /** Filters applied to the candidates afterwards (fewer candidates survive: recall may drop). */
  postFiltered: string[];
  /** Candidates dropped after the query (filtered out, or no longer in the keyword index). */
  dropped: number;
  error?: string;
}

export interface HybridMeta {
  mode: HybridMode;
  /** Why the request ran as a keyword search (`sort`, `near`, `empty query`, `no vector space`). */
  reason?: string;
  k: number;
  /** Weights used (the keyword weight already multiplied by `fallbackWeight` when the keyword side fell back). */
  weights: Record<string, number>;
  /** The keyword side returned partial (OR) matches. */
  keywordFallback?: boolean;
  /** Candidates requested per side. */
  candidates: number;
  /** Fused results that can be paged (≤ candidates × lists). */
  fused: number;
  keyword?: { hits: number; total: number; ms: number };
  spaces: Record<string, SpaceMeta>;
  /**
   * True for fused results: the vector side is approximate nearest-neighbour search, and totals mix keyword counts with
   * vector hits. False when the request ran as a plain keyword search.
   */
  approximate: boolean;
  /** False for fused results: cursors are offsets into the fused list (not stable under concurrent writes). */
  cursorStable: boolean;
}

export interface HybridResponse<D extends Doc = Doc> extends SearchResponse<D> {
  hits: HybridHit<D>[];
}

export interface SpaceWriteResult {
  upserted: number;
  deleted: number;
  /** Vectors embedded by the embedder (the rest were supplied). */
  embedded: number;
  /** Vectorize mutation ids: writes become visible to queries once processed (asynchronously, seconds to minutes). */
  mutationIds: string[];
}

export interface HybridWriteResult extends WriteResult {
  vectors: Record<string, SpaceWriteResult>;
}

/** A Workers AI binding (`env.AI`), the slice the embedder uses. */
export interface AiLike {
  run(model: string, input: Record<string, unknown>, options?: Record<string, unknown>): Promise<unknown>;
}
