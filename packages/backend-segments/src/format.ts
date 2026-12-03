/**
 * On-storage format of a segments index (format 1). See docs/segments-design.md for the full description.
 *
 * ```
 * <prefix>/CURRENT                      → {"gen": 17}  (the pointer; replaced with a conditional put)
 * <prefix>/manifest/<gen>.json          → Manifest (immutable)
 * <prefix>/seg/<id>/post                → postings of every term, in dictionary order
 * <prefix>/seg/<id>/dict                → term dictionary: a B-tree of ≤ 16 KiB nodes
 * <prefix>/seg/<id>/typo                → typo-candidate vocabulary grouped by (first letter, length)
 * <prefix>/seg/<id>/docs, docx          → stored documents in deflate-raw blocks + block offsets
 * <prefix>/seg/<id>/c.<field>           → doc-value columns: stamp, sort / geo values (f64), facet ordinals (u8/u16/u32)
 * <prefix>/seg/<id>/zones               → min / max of numeric doc values per zone of 4,096 documents
 * <prefix>/seg/<id>/ids, idsx           → (hash1, hash2, doc) sorted by hash + the first hash of every page
 * <prefix>/seg/<id>/fv.<n>, fm.<n>      → facet value tables / multi-valued facet ordinals, per facet field
 * <prefix>/seg/<id>/sv.<n>              → string values of sortable field n (first-seen order + sort rank)
 * <prefix>/seg/<id>/del.<gen>           → tombstones: sorted u32 local doc numbers
 * ```
 *
 * Document numbering: a segment's documents are numbered by insertion (`i` = 0 … n−1, oldest first) for stored
 * documents, rows, zones and ids, and by `local = n − 1 − i` (newest first) in postings and tombstones, so queries
 * walk every list newest first. Every document carries a global `stamp` (insertion sequence, kept across merges).
 *
 * @module
 */

export const FORMAT = 1;

/** Documents per posting block. */
export const BLOCK = 128;
/** Posting blocks per superblock (level-0 skip entry). */
export const SUPER = 64;
/** Documents per stored block. */
export const STORED_BLOCK = 32;
/** Documents per zone. */
export const ZONE = 4096;
/** Target dictionary node size. */
export const DICT_NODE = 16 << 10;
/** Upper bound of a stored per-field term weight (BM25 tf saturation: k1 + 1). */
export const TFN_MAX = 2.2;

/** Keyword (filter) terms are `\u0001field\u0001value`; geo cells `\u0002cell`. Text terms never start with these. */
export const kwTerm = (field: string, value: string): string => `\u0001${field}\u0001${value}`;
export const geoTerm = (cell: string): string => `\u0002${cell}`;
export const isTextTerm = (t: string): boolean => t.charCodeAt(0) > 3;

/**
 * A doc-value column (one object per field, `width` bytes per document, by insertion index): `stamp` u32 (relative to
 * the segment's stampMin); `num` 8 bytes (f64; strings as a tagged NaN carrying an `sv` ordinal; null as NaN);
 * `facet` 1 / 2 / 4 bytes: value ordinal + 1 (0 = none), or — 4-byte columns only — high bit + offset into `fm.<k>`
 * for multi-valued documents.
 */
export interface RowField {
  name: string;
  kind: 'stamp' | 'num' | 'facet';
  width: 1 | 2 | 4 | 8;
  obj: string;
}

export interface SegmentMeta {
  id: string;
  /** Documents in the segment (including deleted ones). */
  docs: number;
  /** Deleted documents (tombstones). */
  deleted: number;
  /** Stamps of the oldest / newest document. */
  stampMin: number;
  stampMax: number;
  /** True when stamp(i) = stampMin + i (no gaps): stamps need no row reads. */
  dense: boolean;
  /** Average length in terms of each text field (schema order). */
  avgLen: number[];
  /** Field weights the block maxima were computed with. */
  weights: number[];
  /** Object sizes in bytes, by object name (`post`, `dict`, …). */
  sizes: Record<string, number>;
  /** Root node, levels, term count, and the byte range of the interior nodes (prefetched together). */
  dict: { root: [number, number]; levels: number; terms: number; interior?: [number, number] };
  /** Doc-value columns (narrow per-field objects, so sparse matches read few pages). */
  rows: { fields: RowField[] };
  /** Numeric fields with zone maps, in entry order (each entry: min f64, max f64). `_stamp` is always first. */
  zones: string[];
  /** Facet fields (schema order of `facets`): values in the table, whether the top list is complete. */
  facets: Array<{ field: string; values: number; top: number }>;
  /** Sortable string fields with a string table. */
  strings: string[];
  /** Numeric sortable values are indexed as trie terms (range filters as postings). */
  trie?: boolean;
  /** Tombstones object (key suffix) and the first doc of each 64 KiB page of it. */
  deletes?: { key: string; count: number; pages: number[] };
  created: number;
}

export interface Manifest {
  format: number;
  name: string;
  /** Schema fingerprint (`resolveSchema(schema).fingerprint`). */
  fingerprint: string;
  generation: number;
  /** Next stamp to assign. */
  nextStamp: number;
  /** Next segment number. */
  nextSegment: number;
  /** Live documents. */
  docs: number;
  /** Newest segment first. */
  segments: SegmentMeta[];
  updated: number;
}

export const pointerKey = (prefix: string): string => `${prefix}/CURRENT`;
export const manifestKey = (prefix: string, gen: number): string =>
  `${prefix}/manifest/${String(gen).padStart(10, '0')}.json`;
export const segKey = (prefix: string, seg: string, obj: string): string => `${prefix}/seg/${seg}/${obj}`;
export const segName = (n: number): string => `s${String(n).padStart(8, '0')}`;

export const emptyManifest = (name: string, fingerprint: string): Manifest => ({
  format: FORMAT,
  name,
  fingerprint,
  generation: 0,
  nextStamp: 0,
  nextSegment: 1,
  docs: 0,
  segments: [],
  updated: Date.now(),
});
