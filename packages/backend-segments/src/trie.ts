/**
 * Numeric range filters as postings: every numeric sortable value is indexed as terms at 7 precisions of an
 * order-preserving 32-bit key (the top 32 bits of the IEEE-754 double, sign-flipped), in steps of 4 bits — the trie
 * encoding of Lucene's legacy `NumericRangeQuery` (Apache-2.0; algorithm re-implemented here, no code copied). A range
 * becomes the union of at most ~2 × 15 terms per level; only documents in the two finest edge buckets need their
 * stored value checked.
 *
 * @module
 */
export const TRIE_STEP = 4;
/** Finest indexed shift (buckets of 16 key units ≈ relative width 2^-16 of a double). */
export const TRIE_MIN_SHIFT = 4;
export const TRIE_SHIFTS = [4, 8, 12, 16, 20, 24, 28] as const;

const f64 = new Float64Array(1);
const u32 = new Uint32Array(f64.buffer);
/** Order-preserving 32-bit key of a finite number (little-endian hosts: u32[1] is the high word). */
export function key32(v: number): number {
  f64[0] = v === 0 ? 0 : v; // -0 → 0
  const hi = u32[1]!;
  return hi & 0x80000000 ? ~hi >>> 0 : (hi | 0x80000000) >>> 0;
}

export const trieTerm = (field: string, shift: number, prefix: number): string =>
  `\u0003${field}\u0001${(shift / TRIE_STEP).toString(16)}${prefix.toString(16).padStart((32 - shift) / 4, '0')}`;

/** The trie terms of one value. */
export function trieTerms(field: string, v: number): string[] {
  const k = key32(v);
  return TRIE_SHIFTS.map((s) => trieTerm(field, s, k >>> s));
}

/**
 * Terms covering keys [lo, hi] (inclusive, u32), plus the finest-level edge terms whose documents must be verified
 * (their bucket may hold values outside the range).
 */
export function splitRange(field: string, lo: number, hi: number): { terms: string[]; edges: string[] } {
  const terms: string[] = [];
  if (lo > hi) return { terms, edges: [] };
  const edges = [
    ...new Set([
      trieTerm(field, TRIE_MIN_SHIFT, lo >>> TRIE_MIN_SHIFT),
      trieTerm(field, TRIE_MIN_SHIFT, hi >>> TRIE_MIN_SHIFT),
    ]),
  ];
  // Work in units of the finest bucket: values are (32 − 4)-bit.
  let min = lo >>> TRIE_MIN_SHIFT;
  let max = hi >>> TRIE_MIN_SHIFT;
  const add = (a: number, b: number, shift: number) => {
    for (let p = a >>> shift; p <= b >>> shift; p++) terms.push(trieTerm(field, shift + TRIE_MIN_SHIFT, p));
  };
  const bits = 32 - TRIE_MIN_SHIFT;
  for (let shift = 0; ; shift += TRIE_STEP) {
    const diff = 2 ** (shift + TRIE_STEP);
    const mask = (2 ** TRIE_STEP - 1) * 2 ** shift;
    const hasLower = (min & mask) !== 0;
    const hasUpper = (max & mask) !== mask;
    const nextMin = Math.floor((hasLower ? min + diff : min) / diff) * diff;
    const nextMax = Math.floor((hasUpper ? max - diff : max) / diff) * diff;
    if (shift + TRIE_STEP >= bits || nextMin > nextMax || nextMin < min || nextMax > max) {
      add(min, max, shift);
      break;
    }
    if (hasLower) add(min, min + mask - (min & mask), shift);
    if (hasUpper) add(max - (max & mask), max, shift);
    min = nextMin;
    max = nextMax;
  }
  return { terms, edges };
}

/** Key bounds of a range condition with numeric bounds (null when a bound is a string). */
export function rangeKeys(r: {
  gt?: number | string;
  gte?: number | string;
  lt?: number | string;
  lte?: number | string;
}): [number, number] | null {
  for (const b of [r.gt, r.gte, r.lt, r.lte]) if (b !== undefined && typeof b !== 'number') return null;
  // Exclusive bounds use the same key (the edge bucket is verified exactly).
  const lo =
    r.gte !== undefined || r.gt !== undefined
      ? key32(Math.max(Number(r.gte ?? -Infinity), Number(r.gt ?? -Infinity)))
      : 0;
  const hi =
    r.lte !== undefined || r.lt !== undefined
      ? key32(Math.min(Number(r.lte ?? Infinity), Number(r.lt ?? Infinity)))
      : 0xffffffff;
  return [lo, hi];
}
