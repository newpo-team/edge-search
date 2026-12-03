/**
 * Posting lists: documents (newest first) with a quantized BM25 term-frequency weight per text field, in blocks of
 * 128 documents with two levels of skip data carrying block maxima (block-max pruning).
 *
 * ```
 * df ≤ 128:  [block]
 * df > 128:  [L0 × ⌈blocks / 64⌉][L1 × blocks][block]…
 *   L0 entry: lastDoc u32, dataStart u32, maxImpact u16, fieldMax u8 × nf      (one per 64 blocks)
 *   L1 entry: lastDoc u32, dataEnd u32,   maxImpact u16, fieldMax u8 × nf      (one per block)
 * block:     doc deltas (varint) × count, then for text terms: field mask (varint) × count, tfn (u8) per set bit
 * ```
 *
 * `tfn` is BM25's saturated term frequency `tf (k1 + 1) / (tf + k1 (1 − b + b · len / avgLen))` quantized to 0…255
 * over 0…2.2; the score of a term in a document is `idf × Σ_field weight × tfn`. `maxImpact` is the block maximum of
 * `Σ weight × tfn` with the build-time weights (u16, rounded up), `fieldMax` the per-field maxima (valid for any
 * weights).
 *
 * @module
 */
import { BLOCK, SUPER, TFN_MAX } from './format.js';
import { ByteReader, ByteWriter, readU16, readU32 } from './bytes.js';

/**
 * Dense keyword terms (df ≥ docs / 16 in segments of ≥ 4,096 documents) are stored as a bitmap of the segment's local
 * doc numbers instead (the dense-container idea of Roaring bitmaps): probing sparse candidates against a list that
 * covers most of the segment then reads one or two pages instead of one block per candidate. Flagged by this
 * `maxImpact` value in the dictionary (keyword terms otherwise have 0).
 */
export const BITMAP = 0xffff;
export const useBitmap = (df: number, n: number): boolean => n >= 4096 && df * 16 >= n;

/** Bytes of a skip entry for `nf` scored fields (0 for keyword terms). */
export const entrySize = (nf: number): number => 10 + nf;

/** One term's postings, ready to encode (newest first: docs ascending in local numbering). */
export interface TermPostings {
  docs: ArrayLike<number>;
  /** Text terms: field mask per doc. Absent for keyword terms. */
  masks?: ArrayLike<number>;
  /** Text terms: tfn bytes, one per set mask bit, in doc order. */
  tfns?: ArrayLike<number>;
}

/** Quantizes a BM25 saturated tf (0 … 2.2) to a byte, rounding to nearest (never 0 for a present term). */
export const quantizeTfn = (tfn: number): number => Math.max(1, Math.min(255, Math.round((tfn / TFN_MAX) * 255)));
export const TFN_STEP = TFN_MAX / 255;

/** Encodes one term's postings. Returns the bytes and the term's max impact (u16, build weights). */
export function encodePostings(
  p: TermPostings,
  nf: number,
  weights: readonly number[],
  w: ByteWriter,
): { maxImpact: number } {
  const df = p.docs.length;
  const text = !!p.masks;
  const fieldsOut = text ? nf : 0;
  const wsum = weights.reduce((a, b) => a + b, 0) || 1;
  const nBlocks = Math.ceil(df / BLOCK);
  // tfn offset of each doc
  const blocks: Array<{ last: number; data: Uint8Array; maxImpact: number; fmax: Uint8Array }> = [];
  const bw = new ByteWriter(1024);
  let tp = 0;
  let prevLast = -1;
  let termMax = 0;
  for (let b = 0; b < nBlocks; b++) {
    bw.reset();
    const from = b * BLOCK;
    const to = Math.min(df, from + BLOCK);
    let prev = prevLast;
    for (let k = from; k < to; k++) {
      const d = p.docs[k]!;
      bw.varint(d - prev - 1);
      prev = d;
    }
    let maxImpact = 0;
    const fmax = new Uint8Array(fieldsOut);
    if (text) {
      for (let k = from; k < to; k++) bw.varint(p.masks![k]!);
      for (let k = from; k < to; k++) {
        let m = p.masks![k]!;
        let impact = 0;
        for (let f = 0; m; f++, m = Math.floor(m / 2)) {
          if (!(m & 1)) continue;
          const q = p.tfns![tp++]!;
          bw.u8(q);
          if (q > fmax[f]!) fmax[f] = q;
          impact += weights[f]! * q;
        }
        // Σ w·q / (Σ w · 255) in u16, rounded up so the stored maximum is an upper bound.
        const qi = Math.min(65535, Math.ceil((impact / (wsum * 255)) * 65535));
        if (qi > maxImpact) maxImpact = qi;
      }
    }
    prevLast = prev;
    if (maxImpact > termMax) termMax = maxImpact;
    blocks.push({ last: prev, data: bw.finish(), maxImpact, fmax });
  }
  if (nBlocks === 1) {
    w.bytes(blocks[0]!.data);
    return { maxImpact: termMax };
  }
  const nSuper = Math.ceil(nBlocks / SUPER);
  let dataStart = 0;
  for (let s = 0; s < nSuper; s++) {
    const group = blocks.slice(s * SUPER, (s + 1) * SUPER);
    const last = group[group.length - 1]!;
    w.u32(last.last);
    w.u32(dataStart);
    w.u16(Math.max(...group.map((g) => g.maxImpact)));
    for (let f = 0; f < fieldsOut; f++) w.u8(Math.max(...group.map((g) => g.fmax[f]!)));
    for (const g of group) dataStart += g.data.length;
  }
  let end = 0;
  for (const g of blocks) {
    end += g.data.length;
    w.u32(g.last);
    w.u32(end);
    w.u16(g.maxImpact);
    for (let f = 0; f < fieldsOut; f++) w.u8(g.fmax[f]!);
  }
  for (const g of blocks) w.bytes(g.data);
  return { maxImpact: termMax };
}

/** A decoded block: local doc numbers and, for text terms, the term's per-doc score (query weights applied). */
export interface DecodedBlock {
  docs: Int32Array;
  scores: Float64Array | null;
  last: number;
}

/**
 * Decodes one block. `fieldMul[f]` = query-time multiplier of a tfn byte in field f (idf × term weight × field weight
 * × TFN_STEP); null for keyword terms.
 */
export function decodeBlock(
  bytes: Uint8Array,
  count: number,
  prevLast: number,
  fieldMul: Float64Array | null,
): DecodedBlock {
  const r = new ByteReader(bytes);
  const docs = new Int32Array(count);
  let d = prevLast;
  for (let k = 0; k < count; k++) {
    d += r.varint() + 1;
    docs[k] = d;
  }
  let scores: Float64Array | null = null;
  if (fieldMul) {
    const masks = new Array<number>(count);
    for (let k = 0; k < count; k++) masks[k] = r.varint();
    scores = new Float64Array(count);
    for (let k = 0; k < count; k++) {
      let m = masks[k]!;
      let s = 0;
      for (let f = 0; m; f++, m = Math.floor(m / 2)) if (m & 1) s += fieldMul[f]! * r.u8();
      scores[k] = s;
    }
  }
  return { docs, scores, last: d };
}

/** A skip entry read from L0 / L1. */
export interface SkipEntry {
  last: number;
  /** L0: data start of the superblock; L1: data end of the block. */
  pos: number;
  maxImpact: number;
  fmax: Uint8Array;
}

export function readEntry(b: Uint8Array, at: number, nf: number): SkipEntry {
  return {
    last: readU32(b, at),
    pos: readU32(b, at + 4),
    maxImpact: readU16(b, at + 8),
    fmax: b.slice(at + 10, at + 10 + nf),
  };
}
