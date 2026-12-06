/**
 * BP128 bit-packed posting lists with zero-allocation decoding and L0/L1 block-max skip tables.
 *
 * Block layout (1..128 docs per block):
 * ```
 * [bits: u8]                         bit width of docID deltas (0..32; 0 = contiguous run of delta 0!)
 * [docDeltas: ceil(count*bits/8) B]  little-endian bitstream of (doc[k] - prev - 1)
 * (if text term):
 *   nf <= 8:  [masks: count B]       flat u8 field bitmask per doc (no varints!)
 *   nf <= 16: [masks: count*2 B]     flat u16 LE field bitmask per doc
 *   nf > 16:  [masks: count*4 B]     flat u32 LE field bitmask per doc
 *   [tfns: popcount(masks) B]        u8 quantized BM25 saturated tf per set bit (1..255 over 0..2.2)
 * ```
 *
 * Term layout in `post`:
 * ```
 * df <= 128: [block 0]
 * df > 128:  [L0 × ceil(nBlocks / 64)][L1 × nBlocks][block 0][block 1]…
 *   L0 entry (10 + nf bytes): lastDoc u32, dataStart u32, maxImpact u16, fieldMax u8 × nf
 *   L1 entry (10 + nf bytes): lastDoc u32, dataEnd u32,   maxImpact u16, fieldMax u8 × nf
 * ```
 *
 * Inner decode loops accept a reusable {@link BlockScratch} and perform ZERO heap allocations.
 *
 * @module
 */
import { ByteWriter, readU16, readU32 } from '../bytes.js';
import { BLOCK_V2, SUPER_V2, TFN_MAX_V2 } from './format.js';

/** Step size of 8-bit quantized BM25 saturated tf. */
export const TFN_STEP_V2 = TFN_MAX_V2 / 255;

/** Quantizes BM25 saturated tf `tf*(k1+1)/(tf + k1*(1-b+b*dl/avgdl))` to 1..255 (never 0 for a present term). */
export const quantizeTfnV2 = (tfn: number): number => Math.max(1, Math.min(255, Math.round((tfn / TFN_MAX_V2) * 255)));

/** Bytes per L0/L1 skip entry for `nf` text fields (0 for doc-only keyword postings). */
export const skipEntrySize = (nf: number): number => 10 + nf;

/** Bytes needed to bit-pack `count` unsigned integers of width `bits` (0..32). */
export const bp128PayloadBytes = (count: number, bits: number): number => (count * bits + 7) >>> 3;

/** Reusable per-cursor scratch buffers: zero heap allocations during block decoding. */
export interface BlockScratch {
  /** Decoded local docIDs (`[0..count-1]`). */
  docs: Int32Array;
  /** Decoded per-doc BM25 scores (`[0..count-1]`), populated when `fieldMul` is provided. */
  scores: Float64Array;
  /** Number of valid entries in `docs` / `scores` from the last decode. */
  count: number;
  /** Last docID of the decoded block. */
  lastDoc: number;
}

/** Allocates a reusable {@link BlockScratch} (once per cursor/query, never per block). */
export function createBlockScratch(): BlockScratch {
  return {
    docs: new Int32Array(BLOCK_V2),
    scores: new Float64Array(BLOCK_V2),
    count: 0,
    lastDoc: -1,
  };
}

/** Input postings for one term (local docIDs strictly ascending). */
export interface Bp128TermInput {
  docs: ArrayLike<number>;
  /** Present for text terms: field bitmask per doc. */
  masks?: ArrayLike<number>;
  /** Present for text terms: quantized u8 `tfn` per set mask bit, in doc order. */
  tfns?: ArrayLike<number>;
}

/** Bit-packs `count` unsigned integers (`deltas[0..count-1]`) at exact bit width `bits` into `out` starting at `outOff`. */
export function packBits(deltas: Uint32Array, count: number, bits: number, out: Uint8Array, outOff: number): number {
  const bytes = bp128PayloadBytes(count, bits);
  if (bits === 0 || count === 0) return 0;
  // Zero destination slice first so OR-packing is exact.
  out.fill(0, outOff, outOff + bytes);
  if (bits === 8) {
    for (let i = 0; i < count; i++) out[outOff + i] = deltas[i]!;
    return bytes;
  }
  if (bits === 16) {
    for (let i = 0; i < count; i++) {
      const v = deltas[i]!;
      const p = outOff + (i << 1);
      out[p] = v & 0xff;
      out[p + 1] = (v >>> 8) & 0xff;
    }
    return bytes;
  }
  if (bits === 32) {
    for (let i = 0; i < count; i++) {
      const v = deltas[i]!;
      const p = outOff + (i << 2);
      out[p] = v & 0xff;
      out[p + 1] = (v >>> 8) & 0xff;
      out[p + 2] = (v >>> 16) & 0xff;
      out[p + 3] = (v >>> 24) & 0xff;
    }
    return bytes;
  }
  let bitPos = 0;
  for (let i = 0; i < count; i++) {
    let v = deltas[i]!;
    let rem = bits;
    let byteIdx = outOff + (bitPos >>> 3);
    let bitOff = bitPos & 7;
    while (rem > 0) {
      const take = Math.min(rem, 8 - bitOff);
      const mask = (1 << take) - 1;
      out[byteIdx] = out[byteIdx]! | ((v & mask) << bitOff);
      v >>>= take;
      rem -= take;
      byteIdx++;
      bitOff = 0;
    }
    bitPos += bits;
  }
  return bytes;
}

/**
 * Zero-allocation unpack of one BP128 docID delta block into `outDocs[0..count-1]`, computing running prefix sum
 * starting from `prevLast` (`doc[k] = prev + delta[k] + 1`).
 *
 * Returns bytes consumed (including the 1-byte `bits` header).
 */
export function unpackBP128Docs(
  src: Uint8Array,
  offset: number,
  count: number,
  prevLast: number,
  outDocs: Int32Array,
): number {
  const bits = src[offset]!;
  const p0 = offset + 1;
  const payloadLen = bp128PayloadBytes(count, bits);
  let d = prevLast;

  // Fast specialized unrolled paths for the most common bit widths in inverted indexes.
  if (bits === 0) {
    for (let i = 0; i < count; i++) outDocs[i] = ++d;
    return 1;
  }
  if (bits === 1) {
    let i = 0;
    let p = p0;
    while (i + 8 <= count) {
      const b = src[p++]!;
      d += (b & 1) + 1;
      outDocs[i++] = d;
      d += ((b >>> 1) & 1) + 1;
      outDocs[i++] = d;
      d += ((b >>> 2) & 1) + 1;
      outDocs[i++] = d;
      d += ((b >>> 3) & 1) + 1;
      outDocs[i++] = d;
      d += ((b >>> 4) & 1) + 1;
      outDocs[i++] = d;
      d += ((b >>> 5) & 1) + 1;
      outDocs[i++] = d;
      d += ((b >>> 6) & 1) + 1;
      outDocs[i++] = d;
      d += ((b >>> 7) & 1) + 1;
      outDocs[i++] = d;
    }
    if (i < count) {
      const b = src[p]!;
      for (let shift = 0; i < count; shift++, i++) {
        d += ((b >>> shift) & 1) + 1;
        outDocs[i] = d;
      }
    }
    return 1 + payloadLen;
  }
  if (bits === 2) {
    let i = 0;
    let p = p0;
    while (i + 4 <= count) {
      const b = src[p++]!;
      d += (b & 3) + 1;
      outDocs[i++] = d;
      d += ((b >>> 2) & 3) + 1;
      outDocs[i++] = d;
      d += ((b >>> 4) & 3) + 1;
      outDocs[i++] = d;
      d += ((b >>> 6) & 3) + 1;
      outDocs[i++] = d;
    }
    if (i < count) {
      const b = src[p]!;
      for (let shift = 0; i < count; shift += 2, i++) {
        d += ((b >>> shift) & 3) + 1;
        outDocs[i] = d;
      }
    }
    return 1 + payloadLen;
  }
  if (bits === 4) {
    let i = 0;
    let p = p0;
    while (i + 2 <= count) {
      const b = src[p++]!;
      d += (b & 0xf) + 1;
      outDocs[i++] = d;
      d += (b >>> 4) + 1;
      outDocs[i++] = d;
    }
    if (i < count) {
      d += (src[p]! & 0xf) + 1;
      outDocs[i] = d;
    }
    return 1 + payloadLen;
  }
  if (bits === 8) {
    for (let i = 0; i < count; i++) {
      d += src[p0 + i]! + 1;
      outDocs[i] = d;
    }
    return 1 + payloadLen;
  }
  if (bits === 16) {
    for (let i = 0; i < count; i++) {
      const p = p0 + (i << 1);
      d += (src[p]! | (src[p + 1]! << 8)) + 1;
      outDocs[i] = d;
    }
    return 1 + payloadLen;
  }
  if (bits === 32) {
    for (let i = 0; i < count; i++) {
      const p = p0 + (i << 2);
      const delta = (src[p]! | (src[p + 1]! << 8) | (src[p + 2]! << 16)) + src[p + 3]! * 0x1000000;
      d += delta + 1;
      outDocs[i] = d;
    }
    return 1 + payloadLen;
  }

  // General fast bitstream unpack using a 32-bit shift register (zero allocations, works for any 1..31 bits).
  const mask = bits === 31 ? 0x7fffffff : (1 << bits) - 1;
  let bitPos = 0;
  const end = p0 + payloadLen;
  for (let i = 0; i < count; i++) {
    const byteIdx = p0 + (bitPos >>> 3);
    const bitOff = bitPos & 7;
    let acc = src[byteIdx]! >>> bitOff;
    let have = 8 - bitOff;
    let nextByte = byteIdx + 1;
    while (have < bits && nextByte < end) {
      acc |= src[nextByte++]! << have;
      have += 8;
    }
    d += (acc & mask) + 1;
    outDocs[i] = d;
    bitPos += bits;
  }
  return 1 + payloadLen;
}

/**
 * Decodes one BP128 posting block (docIDs + optional BM25 scores) into `scratch` with ZERO heap allocations.
 *
 * - Pass `fieldMul = null` to decode docIDs only (skipping mask & tfn scoring completely).
 * - `fieldMul[f]` = `idf * termWeight * fieldWeight[f] * TFN_STEP_V2`.
 */
export function decodeBp128Block(
  src: Uint8Array,
  offset: number,
  count: number,
  prevLast: number,
  nf: number,
  fieldMul: Float64Array | null,
  scratch: BlockScratch,
): void {
  const docs = scratch.docs;
  const consumed = unpackBP128Docs(src, offset, count, prevLast, docs);
  scratch.count = count;
  scratch.lastDoc = count > 0 ? docs[count - 1]! : prevLast;

  if (!fieldMul || nf === 0) return;

  const scores = scratch.scores;
  const maskOff = offset + consumed;
  if (nf <= 8) {
    let tfnPos = maskOff + count;
    // Specialized fast path for nf <= 4 (covers typical 1–4 text field schemas with zero loop overhead).
    if (nf <= 4) {
      const m0 = fieldMul[0] ?? 0;
      const m1 = fieldMul[1] ?? 0;
      const m2 = fieldMul[2] ?? 0;
      const m3 = fieldMul[3] ?? 0;
      for (let k = 0; k < count; k++) {
        const mask = src[maskOff + k]!;
        let s = 0;
        if (mask & 1) s += m0 * src[tfnPos++]!;
        if (mask & 2) s += m1 * src[tfnPos++]!;
        if (mask & 4) s += m2 * src[tfnPos++]!;
        if (mask & 8) s += m3 * src[tfnPos++]!;
        scores[k] = s;
      }
      return;
    }
    for (let k = 0; k < count; k++) {
      let mask = src[maskOff + k]!;
      let s = 0;
      let f = 0;
      while (mask) {
        if (mask & 1) s += fieldMul[f]! * src[tfnPos++]!;
        mask >>>= 1;
        f++;
      }
      scores[k] = s;
    }
    return;
  }
  const maskWidth = nf <= 16 ? 2 : 4;
  let tfnPos = maskOff + count * maskWidth;
  for (let k = 0; k < count; k++) {
    let mask = maskWidth === 2 ? readU16(src, maskOff + (k << 1)) : readU32(src, maskOff + (k << 2));
    let s = 0;
    let f = 0;
    while (mask) {
      if (mask & 1) s += fieldMul[f]! * src[tfnPos++]!;
      mask >>>= 1;
      f++;
    }
    scores[k] = s;
  }
}

/**
 * Encodes one term's complete BP128 postings (plus L0 & L1 block-max skip tables when `df > 128`) into `w`.
 * Returns `{ maxImpact, bytesWritten }` where `maxImpact` is the u16 global upper bound at build weights.
 */
export function encodeBp128Postings(
  input: Bp128TermInput,
  nf: number,
  weights: readonly number[],
  w: ByteWriter,
): { maxImpact: number; bytesWritten: number } {
  const startLen = w.length;
  const df = input.docs.length;
  if (df === 0) return { maxImpact: 0, bytesWritten: 0 };

  const isText = input.masks !== undefined && input.tfns !== undefined && nf > 0;
  const fieldsOut = isText ? nf : 0;
  const wsum = weights.reduce((a, b) => a + b, 0) || 1;
  const nBlocks = Math.ceil(df / BLOCK_V2);

  const deltas = new Uint32Array(BLOCK_V2);
  const blockBuf = new Uint8Array(1 + BLOCK_V2 * 4 + BLOCK_V2 * 4 + BLOCK_V2 * Math.max(1, fieldsOut));
  const blocks: Array<{ last: number; data: Uint8Array; maxImpact: number; fmax: Uint8Array }> = [];

  let tp = 0;
  let prevLast = -1;
  let termMax = 0;

  for (let b = 0; b < nBlocks; b++) {
    const from = b * BLOCK_V2;
    const to = Math.min(df, from + BLOCK_V2);
    const count = to - from;
    let prev = prevLast;
    let maxDelta = 0;
    for (let k = 0; k < count; k++) {
      const d = input.docs[from + k]!;
      const delta = d - prev - 1;
      if (delta < 0) throw new Error(`bp128: docIDs must be strictly ascending (got ${d} after ${prev})`);
      deltas[k] = delta;
      if (delta > maxDelta) maxDelta = delta;
      prev = d;
    }
    const bits = maxDelta === 0 ? 0 : 32 - Math.clz32(maxDelta);
    blockBuf[0] = bits;
    let pos = 1 + packBits(deltas, count, bits, blockBuf, 1);

    let maxImpact = 0;
    const fmax = new Uint8Array(fieldsOut);
    if (isText) {
      const masks = input.masks!;
      const tfns = input.tfns!;
      if (nf <= 8) {
        for (let k = 0; k < count; k++) blockBuf[pos++] = masks[from + k]! & 0xff;
      } else if (nf <= 16) {
        for (let k = 0; k < count; k++) {
          const m = masks[from + k]!;
          blockBuf[pos++] = m & 0xff;
          blockBuf[pos++] = (m >>> 8) & 0xff;
        }
      } else {
        for (let k = 0; k < count; k++) {
          const m = masks[from + k]!;
          blockBuf[pos++] = m & 0xff;
          blockBuf[pos++] = (m >>> 8) & 0xff;
          blockBuf[pos++] = (m >>> 16) & 0xff;
          blockBuf[pos++] = (m >>> 24) & 0xff;
        }
      }
      for (let k = 0; k < count; k++) {
        let m = masks[from + k]!;
        let impact = 0;
        for (let f = 0; m; f++, m >>>= 1) {
          if (!(m & 1)) continue;
          const q = tfns[tp++]!;
          blockBuf[pos++] = q;
          if (q > fmax[f]!) fmax[f] = q;
          impact += weights[f]! * q;
        }
        // Round up so stored u16 maxImpact is always a sound upper bound for Block-Max WAND.
        const qi = Math.min(65535, Math.ceil((impact / (wsum * 255)) * 65535));
        if (qi > maxImpact) maxImpact = qi;
      }
    }

    prevLast = prev;
    if (maxImpact > termMax) termMax = maxImpact;
    blocks.push({ last: prev, data: blockBuf.slice(0, pos), maxImpact, fmax });
  }

  if (nBlocks === 1) {
    w.bytes(blocks[0]!.data);
    return { maxImpact: termMax, bytesWritten: w.length - startLen };
  }

  const nSuper = Math.ceil(nBlocks / SUPER_V2);
  let dataStart = 0;
  for (let s = 0; s < nSuper; s++) {
    const bFrom = s * SUPER_V2;
    const bTo = Math.min(nBlocks, bFrom + SUPER_V2);
    const last = blocks[bTo - 1]!.last;
    let sMax = 0;
    for (let bi = bFrom; bi < bTo; bi++) {
      if (blocks[bi]!.maxImpact > sMax) sMax = blocks[bi]!.maxImpact;
    }
    w.u32(last);
    w.u32(dataStart);
    w.u16(sMax);
    for (let f = 0; f < fieldsOut; f++) {
      let fm = 0;
      for (let bi = bFrom; bi < bTo; bi++) {
        const v = blocks[bi]!.fmax[f]!;
        if (v > fm) fm = v;
      }
      w.u8(fm);
    }
    for (let bi = bFrom; bi < bTo; bi++) dataStart += blocks[bi]!.data.length;
  }

  let end = 0;
  for (let bi = 0; bi < nBlocks; bi++) {
    const g = blocks[bi]!;
    end += g.data.length;
    w.u32(g.last);
    w.u32(end);
    w.u16(g.maxImpact);
    for (let f = 0; f < fieldsOut; f++) w.u8(g.fmax[f]!);
  }
  for (let bi = 0; bi < nBlocks; bi++) w.bytes(blocks[bi]!.data);
  return { maxImpact: termMax, bytesWritten: w.length - startLen };
}

/**
 * Zero-allocation view over a term's L0 & L1 skip tables (raw bytes, no `SkipEntry` object allocations).
 * Enables synchronous Block-Max WAND / MaxScore pruning and batch block range planning before any async fetch.
 */
export class SkipTableView {
  readonly nBlocks: number;
  readonly nSuper: number;
  readonly es: number;
  readonly l0Bytes: number;
  readonly l1Bytes: number;
  readonly dataRelOffset: number;

  constructor(
    readonly df: number,
    readonly nf: number,
    readonly l0Buf: Uint8Array,
    readonly l0Off = 0,
    readonly l1Buf: Uint8Array | null = null,
    readonly l1Off = 0,
  ) {
    this.nBlocks = Math.ceil(df / BLOCK_V2);
    this.nSuper = this.nBlocks <= 1 ? 0 : Math.ceil(this.nBlocks / SUPER_V2);
    this.es = skipEntrySize(nf);
    this.l0Bytes = this.nSuper * this.es;
    this.l1Bytes = this.nBlocks <= 1 ? 0 : this.nBlocks * this.es;
    this.dataRelOffset = this.l0Bytes + this.l1Bytes;
  }

  /** Byte offsets of L0, L1, and block data relative to a term's start offset in `post`. */
  static layout(
    df: number,
    nf: number,
  ): {
    nBlocks: number;
    nSuper: number;
    es: number;
    l0Bytes: number;
    l1Bytes: number;
    dataRelOffset: number;
  } {
    const nBlocks = Math.ceil(df / BLOCK_V2);
    const es = skipEntrySize(nf);
    if (nBlocks <= 1) return { nBlocks, nSuper: 0, es, l0Bytes: 0, l1Bytes: 0, dataRelOffset: 0 };
    const nSuper = Math.ceil(nBlocks / SUPER_V2);
    const l0Bytes = nSuper * es;
    const l1Bytes = nBlocks * es;
    return { nBlocks, nSuper, es, l0Bytes, l1Bytes, dataRelOffset: l0Bytes + l1Bytes };
  }

  l0LastDoc(s: number): number {
    return readU32(this.l0Buf, this.l0Off + s * this.es);
  }

  l0DataStart(s: number): number {
    return readU32(this.l0Buf, this.l0Off + s * this.es + 4);
  }

  l0MaxImpact(s: number): number {
    return readU16(this.l0Buf, this.l0Off + s * this.es + 8);
  }

  l0FieldMax(s: number, f: number): number {
    return this.l0Buf[this.l0Off + s * this.es + 10 + f]!;
  }

  l1LastDoc(b: number): number {
    return readU32(this.l1Buf!, this.l1Off + b * this.es);
  }

  l1DataEnd(b: number): number {
    return readU32(this.l1Buf!, this.l1Off + b * this.es + 4);
  }

  l1MaxImpact(b: number): number {
    return readU16(this.l1Buf!, this.l1Off + b * this.es + 8);
  }

  l1FieldMax(b: number, f: number): number {
    return this.l1Buf![this.l1Off + b * this.es + 10 + f]!;
  }

  /** Relative byte range `[start, end)` of block `b` inside the block-data region (after L0+L1). */
  blockDataRange(b: number): [number, number] {
    const end = this.l1DataEnd(b);
    const start = b === 0 ? 0 : b % SUPER_V2 === 0 ? this.l0DataStart(Math.floor(b / SUPER_V2)) : this.l1DataEnd(b - 1);
    return [start, end];
  }

  /** Previous block's last docID (`-1` for block 0). */
  blockPrevLast(b: number): number {
    if (b === 0) return -1;
    if (b % SUPER_V2 === 0) return this.l0LastDoc(Math.floor(b / SUPER_V2) - 1);
    return this.l1LastDoc(b - 1);
  }

  /** Number of docIDs in block `b`. */
  blockCount(b: number): number {
    return b === this.nBlocks - 1 ? this.df - b * BLOCK_V2 : BLOCK_V2;
  }

  /** Binary search in L0 for first superblock whose `lastDoc >= doc`, or `-1`. */
  findSuper(doc: number): number {
    let lo = 0;
    let hi = this.nSuper - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (this.l0LastDoc(mid) >= doc) {
        ans = mid;
        hi = mid - 1;
      } else lo = mid + 1;
    }
    return ans;
  }

  /** Binary search in L1 (within superblock `s`) for first block whose `lastDoc >= doc`, or `-1`. */
  findBlock(doc: number): number {
    const s = this.findSuper(doc);
    if (s < 0) return -1;
    let lo = s * SUPER_V2;
    let hi = Math.min(this.nBlocks - 1, lo + SUPER_V2 - 1);
    let ans = hi;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (this.l1LastDoc(mid) >= doc) {
        ans = mid;
        hi = mid - 1;
      } else lo = mid + 1;
    }
    return ans;
  }

  /** Upper bound score for superblock `s` (or block `b` when `isL1 = true`). */
  entryBound(idx: number, isL1: boolean, fieldMul: Float64Array, combinedMul: number, sameWeights: boolean): number {
    const buf = isL1 ? this.l1Buf! : this.l0Buf;
    const base = (isL1 ? this.l1Off : this.l0Off) + idx * this.es;
    let fb = 0;
    for (let f = 0; f < this.nf; f++) fb += fieldMul[f]! * buf[base + 10 + f]!;
    if (sameWeights) {
      const mi = readU16(buf, base + 8);
      const tight = combinedMul * ((mi + 1) / 65535);
      if (tight < fb) fb = tight;
    }
    return fb * (1 + 1e-9);
  }
}
