/**
 * `@edge-search/core` — the backend-agnostic search API (types), text analysis, query parsing, filters, facets,
 * highlighting, cursors and merging shared by every edge-search backend.
 *
 * @packageDocumentation
 */
export type * from './types.js';
export { SearchError, type SearchErrorCode } from './errors.js';
export {
  createAnalyzer,
  DEFAULT_STOP_WORDS,
  normalize,
  porterStem,
  stem,
  textOf,
  tokenize,
  valuesOf,
  type Analyzer,
  type Word,
} from './text.js';
export { parseQuery, isEmptyQuery, type ParsedQuery, type QueryTerm } from './query.js';
export {
  bestCorrection,
  boundedDistance,
  FIRST_LETTER_MIN_LENGTH,
  surfaceForm,
  typoBudget,
  typoWeight,
} from './distance.js';
export { bm25, idf, BM25_B, BM25_K1 } from './bm25.js';
export { fuzzyTerms, deleteKeys, DELETE_KEY_PREFIX } from './fuzzy.js';
export { hash53, shardOf } from './hash.js';
export { docId, project, resolveSchema, storedPart, type ResolvedSchema } from './schema.js';
export {
  compareValues,
  matchesFilters,
  normalizeFilters,
  sortValue,
  type KeywordFilter,
  type NormalizedFilter,
  type RangeFilter,
} from './filters.js';
export { mergeFacets, scaleFacets, topValues } from './facets.js';
export { decodeCursor, encodeCursor, queryKey } from './cursor.js';
export { annotate, escapeHtml, highlight, makeMatcher, termMatches, type TermMatcher } from './highlight.js';
export { compareMerged, mergeSorted, reciprocalRankFusion, type SourcedHit } from './merge.js';
export {
  checkCollapse,
  checkFacets,
  collapseValue,
  disjunctiveFields,
  MAX_COLLAPSE_DEPTH,
  withoutField,
  DISTANCE,
  checkSort,
  DEFAULT_FACET_LIMIT,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  ms,
  now,
  paging,
  type Paging,
} from './request.js';
export {
  bytesStream,
  concat,
  DEFAULT_MAX_LINE,
  gunzip,
  gunzipStream,
  gunzipText,
  gzip,
  gzipStream,
  limitBytes,
  ndjsonStream,
  readBounded,
  readLines,
  readNdjson,
  type LineOptions,
} from './compress.js';
export {
  BlobWriter,
  blobStream,
  DEFAULT_PART_SIZE,
  MIN_PART_SIZE,
  putStream,
  readNdjsonObject,
  type PutStreamOptions,
  type PutStreamResult,
} from './blob.js';
export {
  boostMultiplier,
  checkNear,
  coverCells,
  DEFAULT_BOOST_DEPTH,
  distance2Sql,
  distanceKm,
  GEO_PRECISIONS,
  geoCells,
  geohash,
  kmPerDegLng,
  numericMultiplier,
  pinRanking,
  pointOf,
  recencyMultiplier,
  resolveRanking,
  type ResolvedRanking,
} from './ranking.js';
export {
  compareSearches,
  DualWriteIndex,
  type DualWriteMode,
  type DualWriteOptions,
  type SearchComparison,
} from './dual.js';
