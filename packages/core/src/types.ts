/**
 * The backend-agnostic search API. Every backend (memory, sqlite, sharded, …) implements {@link SearchIndex} and passes
 * the shared contract suite, so an application can move between backends without touching its search calls.
 *
 * @module
 */

/** A document: a flat JSON record. */
export type Doc = Record<string, unknown>;

/** A keyword or sort value. */
export type Scalar = string | number | boolean;

/** A full-text field. */
export interface TextField {
  /** Score multiplier for matches in this field (default 1). */
  weight?: number;
}

/** Text analysis options shared by indexing and querying (they must match, so they live in the schema). */
export interface TextOptions {
  /**
   * Words dropped from documents and queries. Default: a short English list ({@link DEFAULT_STOP_WORDS}).
   * `false` keeps every word.
   */
  stopWords?: readonly string[] | false;
  /**
   * English stemming. `true` (default): light plural folding only (`agents → agent`, `companies → company`).
   * `'porter'`: the Porter stemmer (`running → run`, `engineering → engin`) — more recall across word forms, less
   * precision (`engineer` and `engineering` meet, `university` and `universe` too); typo budgets and "did you mean"
   * apply to stems. `false`: none.
   */
  stemming?: boolean | 'porter';
  /**
   * How runs of Chinese / Japanese / Thai / Lao / Khmer / Myanmar text (written without spaces) are split:
   * `'words'` (default) uses `Intl.Segmenter` dictionary segmentation; `'bigrams'` indexes overlapping character pairs
   * (more recall, larger index, no dictionary needed).
   */
  cjk?: 'words' | 'bigrams';
  /**
   * Query-time synonyms: token → alternative tokens (single words, applied after normalization and stemming).
   * Declare both directions if you want them symmetric.
   */
  synonyms?: Record<string, readonly string[]>;
}

/** Describes the documents an index holds and how each field is used. */
export interface SearchSchema<D extends Doc = Doc> {
  /** Field holding the document's unique id (any scalar; stringified). Autocompletes the document's keys. */
  id: Extract<keyof D, string> | (string & {});
  /**
   * Full-text fields and their weights. Order matters: the FIRST field is the "head" (name / title) and gets an extra
   * boost in backends that support it when the whole query matches it exactly or as a leading phrase.
   */
  fields: Record<string, TextField>;
  /** Keyword fields usable in `filters` (exact match on string | number | boolean, or arrays of them). */
  filterable?: readonly string[];
  /** Keyword fields whose value counts can be requested with `facets`. */
  facets?: readonly string[];
  /** Fields usable in `sort` and in range filters (`gte` / `lte` …); values are numbers or strings. */
  sortable?: readonly string[];
  /** Fields returned in `hit.doc` (default: the whole document). The id field is always kept. */
  stored?: readonly string[];
  /** Tokenizer options. Changing them requires a reindex. */
  text?: TextOptions;
  /**
   * Point location of a document for `near` filters and distance sorting: names of two numeric fields holding the
   * latitude and longitude in degrees. Documents without both are never "near" anything.
   */
  geo?: { lat: string; lng: string };
  /** Default ranking boosts for text queries (a request's `boost` overrides them; `boost: false` turns them off). */
  ranking?: RankingOptions;
}

/**
 * Boosts multiply the BM25 score of a text query: `score × recency × Π numeric`. Boost fields must be `sortable`.
 * Backends that rank inside the index (sqlite) apply them to the top `depth` BM25 candidates per shard.
 */
export interface RankingOptions {
  /** Favour recent documents: a decay curve on a numeric date field (epoch ms, s or days — your choice of unit). */
  recency?: RecencyBoost;
  /** Favour documents with a larger numeric value (popularity, sponsorship strength, …). */
  numeric?: readonly NumericBoost[];
  /** Candidates re-scored per shard (default 200; at least the requested page end). */
  depth?: number;
}

export interface RecencyBoost {
  /** Numeric sortable field holding the date (e.g. `posted_day` in days, `updated_at` in ms). */
  field: string;
  /** "Now" in the field's unit. Default: the current time in `unit`. */
  origin?: number;
  /** Unit of the field when `origin` is omitted: `'ms'` (default), `'s'` or `'days'` (since 1970-01-01). */
  unit?: 'ms' | 's' | 'days';
  /** Age (in the field's unit) at which the decay reaches `decay`. Required. */
  scale: number;
  /** Age that counts as fresh (no decay), default 0. */
  offset?: number;
  /** Decay value at `offset + scale` (0 < decay < 1, default 0.5). */
  decay?: number;
  /** Curve: `'exp'` (default), `'gauss'` or `'linear'`. */
  curve?: 'exp' | 'gauss' | 'linear';
  /**
   * How much recency can change the score: the multiplier is `1 − weight + weight × decay(age)`, so the oldest
   * documents keep `1 − weight` of their score. 0…1, default 0.5.
   */
  weight?: number;
}

export interface NumericBoost {
  /** Numeric sortable field. Missing / non-numeric values count as 0. */
  field: string;
  /** Multiplier: `1 + min(max, factor × modifier(value))`. Default factor 1. */
  factor?: number;
  /** Applied to the value first: `'none'` (default), `'log1p'` or `'sqrt'`. Negative values count as 0. */
  modifier?: 'none' | 'log1p' | 'sqrt';
  /** Cap on the added boost (default 1, i.e. at most ×2). */
  max?: number;
}

/** A radius filter around a point. */
export interface NearFilter {
  lat: number;
  lng: number;
  /** Radius in kilometres (> 0). */
  radiusKm: number;
}

/** A filter condition on one field. */
export type FilterCondition =
  /** Equals this value. */
  | Scalar
  /** Carries ALL of these values (a document's array field must contain each). */
  | readonly Scalar[]
  /** Carries at least one of these values. */
  | { any: readonly Scalar[] }
  /** Carries all of these values. */
  | { all: readonly Scalar[] }
  /** Carries none of these values. */
  | { not: readonly Scalar[] }
  /** Range on a sortable field (bounds compare as numbers when both sides are numbers, else as strings). */
  | RangeCondition;

export interface RangeCondition {
  gt?: number | string;
  gte?: number | string;
  lt?: number | string;
  lte?: number | string;
}

export interface SortKey {
  field: string;
  /** Default `'asc'`. */
  dir?: 'asc' | 'desc';
}

export interface HighlightOptions {
  /** Fields to highlight (default: every text field that matched). */
  fields?: readonly string[];
  /** Markup around a match (default `<mark>` / `</mark>`). */
  pre?: string;
  post?: string;
  /** Escape HTML in the source text (default true — the result is meant for innerHTML). */
  escapeHtml?: boolean;
  /**
   * Field text longer than this many words is cut to a window of this size around the best match (a snippet).
   * Default 30; 0 = never cut.
   */
  snippetWords?: number;
  /** Text marking a cut (default `…`). */
  ellipsis?: string;
}

export interface SearchRequest {
  /**
   * Free text. Words are ANDed; `"quoted phrases"` match in order; `-word` excludes. The last word is prefix-completed
   * unless the query ends with a space (search-as-you-type). Empty = every document passing the filters.
   */
  q?: string;
  /** field → condition. Conditions on different fields are ANDed; `undefined` / `null` conditions are ignored. */
  filters?: Record<string, FilterCondition | null | undefined>;
  /** Facet fields to count over the matched set (not just the page). */
  facets?: readonly string[];
  /** Max values returned per facet (default 30). */
  facetLimit?: number;
  /**
   * Disjunctive facets (multi-select filter UIs): a facet listed here is counted as if the request had no filter on
   * that facet's own field, so the counts show what selecting another value would add. `true` = every requested facet.
   * Facets without a filter on their own field are counted normally. Same request, same round trip.
   */
  disjunctiveFacets?: boolean | readonly string[];
  /** Default: relevance (score desc). Several keys = tie-breakers in order. */
  sort?: readonly SortKey[];
  /** 1-based page (default 1); clamped to the last page. Ignored when `cursor` is given. */
  page?: number;
  /** Hits per page (default 20, max 1000). */
  limit?: number;
  /** Opaque cursor from a previous response's `cursor`: the next page, stable under concurrent writes. */
  cursor?: string;
  /** Typo tolerance (default true). */
  fuzzy?: boolean;
  /** Prefix-complete the last query word (default true). */
  prefix?: boolean;
  /** Return marked-up text per matched field in `hit.highlights`. */
  highlight?: boolean | HighlightOptions;
  /** Return the index terms each hit matched per field in `hit.matches`. */
  matches?: boolean;
  /** Return only these document fields in `hit.doc` (default: all stored fields). `[]` = no doc. */
  fields?: readonly string[];
  /** Sharded backend: give up on a shard after this many milliseconds and return partial results. */
  timeoutMs?: number;
  /** Attach a resume cursor to every hit (`hit.cursor`). Used by the sharded backend to page each shard exactly. */
  hitCursors?: boolean;
  /** Override the schema's ranking boosts for this text query (`false` = plain BM25). */
  boost?: RankingOptions | false;
  /**
   * Collapse results by a keyword field: one hit per distinct value (the best one in the requested order), with the
   * number of matching documents sharing it in `hit.group`. `total` / paging then count groups.
   */
  collapse?: CollapseOptions;
  /** Only documents within `radiusKm` of a point (needs `schema.geo`). Sort by distance with `sort: [{ field: '_distance' }]`. */
  near?: NearFilter;
}

export interface CollapseOptions {
  /**
   * A `filterable` or `facets` field (stored). Arrays collapse on their first value; documents without a value are not
   * collapsed (each is its own group, `value: null`).
   */
  field: string;
  /**
   * Window-limited backends (sqlite): matches examined per shard to build groups (default max(200, 5 × groups up to the
   * end of the page), at most 5,000). The memory backend always groups every match.
   */
  depth?: number;
}

export interface SearchHit<D extends Doc = Doc> {
  id: string;
  /** Relevance score (higher is better); only comparable within one response. 0 for an empty query. */
  score: number;
  /** The stored document (or the requested `fields` of it). */
  doc?: D;
  /** field → text with matches marked (when `highlight` was requested). */
  highlights?: Record<string, string>;
  /** field → matched index terms (when `matches` was requested). */
  matches?: Record<string, string[]>;
  /** The hit's sort values, one per `sort` key (only when the request had `sort`). */
  sort?: Array<number | string | null>;
  /** Cursor resuming right after this hit (only with `hitCursors`). */
  cursor?: string;
  /** Distance from `near` in kilometres (when the request had `near`). */
  distanceKm?: number;
  /** With `collapse`: the group's value and how many matching documents share it (this one included). */
  group?: { value: string | null; count: number };
}

export interface ShardStatus {
  shard: number;
  ok: boolean;
  took: number;
  error?: string;
  /** The shard did not answer within `timeoutMs`. */
  timedOut?: boolean;
  /** The first attempt failed fast and the shard was asked again (see `ok` for the outcome). */
  retried?: boolean;
  /** From the shard's own `meta`, when it reports them (sqlite shards do): cost and plan of its part of the search. */
  rowsRead?: number;
  statements?: number;
  roundTrips?: number;
  sortExact?: boolean;
  rankWindowed?: boolean;
  fallback?: boolean;
}

export interface SearchResponse<D extends Doc = Doc> {
  hits: SearchHit<D>[];
  /** field → value → count, values in descending count order. */
  facets: Record<string, Record<string, number>>;
  /** Number of matching documents (an estimate when `totalExact` is false). */
  total: number;
  /** False when `total` is an estimate (very broad queries on large indexes). */
  totalExact: boolean;
  /** False when facet counts were extrapolated from a sample of the matches. */
  facetsExact: boolean;
  /**
   * With `collapse`: false when groups were built from a window of the matches (sqlite: the top `depth` per shard), so
   * group counts are lower bounds and groups whose every match lies beyond the window are missing.
   */
  collapseExact?: boolean;
  page: number;
  pages: number;
  limit: number;
  /** Pass as `cursor` to get the next page; null on the last page. */
  cursor: string | null;
  /** Milliseconds spent inside the backend. */
  took: number;
  /** Version of the index that answered. */
  version: string;
  /** "Did you mean": the query with typo corrections applied, when any were used or would help. */
  suggestion?: string;
  /** Sharded backend: true when at least one shard failed or timed out (results are incomplete). */
  partial?: boolean;
  /** Backend diagnostics (rows read, statements, per-shard status). */
  meta?: SearchMeta;
}

export interface SearchMeta {
  rowsRead?: number;
  rowsWritten?: number;
  statements?: number;
  shards?: ShardStatus[];
  [key: string]: unknown;
}

export interface WriteResult {
  /** Documents written (inserted or replaced) or removed. */
  count: number;
  rowsWritten?: number;
  rowsRead?: number;
}

export type BackendName = 'memory' | 'sqlite' | 'sharded' | 'segments' | (string & {});

/** The one interface every backend implements. */
export interface SearchIndex<D extends Doc = Doc> {
  readonly backend: BackendName;
  readonly name: string;
  readonly schema: SearchSchema<D>;
  /** Version of the data this index answers from. */
  readonly version: string;
  /** Insert or replace documents by id. */
  upsert(docs: Iterable<D>): Promise<WriteResult>;
  /** Remove documents by id (unknown ids are ignored). */
  remove(ids: Iterable<string>): Promise<WriteResult>;
  /** Fetch stored documents by id (missing ids are skipped). */
  get(ids: readonly string[]): Promise<D[]>;
  search(req?: SearchRequest): Promise<SearchResponse<D>>;
  count(): Promise<number>;
  /** Persist the index (memory: a versioned snapshot in R2). Returns the object key, or null when unsupported. */
  snapshot?(): Promise<string | null>;
}

/** Metadata stored with a blob. */
export interface BlobPutOptions {
  httpMetadata?: { contentType?: string; contentEncoding?: string };
  customMetadata?: Record<string, string>;
}

/** An R2 multipart upload (every part but the last must have the same size, ≥ 5 MiB). */
export interface BlobMultipartUpload {
  uploadPart(partNumber: number, data: Uint8Array): Promise<{ partNumber: number; etag: string }>;
  complete(parts: Array<{ partNumber: number; etag: string }>): Promise<unknown>;
  abort?(): Promise<void>;
}

/**
 * The slice of an R2 bucket binding the library uses (an `R2Bucket` satisfies it; tests use a Map-backed fake).
 * Large objects are read through `body` (a stream) and written through `createMultipartUpload`; a store without
 * them is read / written in one buffer (fine for tests, not for large data in a Worker).
 */
export interface BlobStore {
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer>; body?: ReadableStream } | null>;
  put(
    key: string,
    value: ArrayBuffer | ArrayBufferView | string | ReadableStream,
    options?: BlobPutOptions,
  ): Promise<unknown>;
  createMultipartUpload?(key: string, options?: BlobPutOptions): Promise<BlobMultipartUpload>;
  list?(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<{
    objects: Array<{ key: string; size: number }>;
    truncated: boolean;
    cursor?: string;
  }>;
  delete?(keys: string | string[]): Promise<void>;
}
