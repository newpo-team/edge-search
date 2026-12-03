/**
 * `@edge-search/hybrid` — hybrid (keyword + vector) search for edge-search. Wraps any keyword index with one or more
 * vector spaces on Cloudflare Vectorize, embeds with Workers AI (or takes vectors you computed), queries both sides in
 * parallel and fuses them with weighted reciprocal rank fusion.
 *
 *   const clips = new HybridIndex({
 *     keyword: new SqliteIndex({ driver: d1Driver(env.DB), name: 'clips', schema }),
 *     spaces: [{ name: 'text', store: env.CLIPS_TEXT, embedder: workersAiEmbedder(env.AI), embed: ['caption', 'transcript'] }],
 *     tenant: { field: 'ownerId' },
 *     metadata: { videoId: 'string', duration: 'number' },
 *   });
 *   await clips.search({ q: 'the moment the dog catches the frisbee', filters: { ownerId: user.id } });
 *
 * @packageDocumentation
 */
export type * from './types.js';
export { HybridIndex } from './hybrid.js';
export { weightedRrf, type FusedItem, type RankedList } from './fusion.js';
export {
  cachedEmbedder,
  clearQueryCache,
  DEFAULT_EMBEDDING_MODEL,
  parseEmbeddings,
  WORKERS_AI_MODELS,
  workersAiEmbedder,
  type WorkersAiEmbedderOptions,
} from './embedder.js';
export {
  coerce,
  MemoryVectorStore,
  translateFilters,
  vectorMetadata,
  VECTORIZE_LIMITS,
  type MemoryVectorStoreOptions,
  type TranslatedFilter,
} from './vectors.js';
export { hashEmbedder } from './testing.js';
