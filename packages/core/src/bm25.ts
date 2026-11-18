/**
 * BM25 scoring helpers (Robertson / Spärck Jones with the Lucene-style `1 +` IDF that never goes negative).
 * The memory backend scores with these; SQLite FTS5 uses the same formula internally (`bm25()`), with k1 = 1.2,
 * b = 0.75.
 *
 * @module
 */
export const BM25_K1 = 1.2;
export const BM25_B = 0.75;

/** Inverse document frequency of a term found in `df` of `n` documents. */
export function idf(n: number, df: number): number {
  return Math.log(1 + (n - df + 0.5) / (df + 0.5));
}

/** BM25 contribution of one term in one field. */
export function bm25(tf: number, len: number, avgLen: number, termIdf: number, k1 = BM25_K1, b = BM25_B): number {
  if (tf <= 0) return 0;
  return (termIdf * tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * len) / (avgLen || 1)));
}
