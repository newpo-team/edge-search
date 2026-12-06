/**
 * Compact Roaring Bitmap codec over 32-bit local docIDs (65,536-doc chunks).
 *
 * Each 16-bit high-key chunk picks the smallest container representation:
 * - `Array` (`type = 0`): sorted `Uint16Array` (`card < 4,096`, `2 * card` bytes).
 * - `Bitmap` (`type = 1`): fixed `Uint32Array(2048)` (`8,192` bytes, `card >= 4,096`).
 * - `Run` (`type = 2`): sorted `(start: u16, lenMinus1: u16)` pairs when `4 * nRuns < min(2 * card, 8192)`.
 *
 * Binary wire format:
 * ```
 * [numChunks: u16][totalCard: u32]
 * per chunk (8 B): [key: u16][type: u8][reserved: u8][cardMinus1: u16][dataLen: u16]
 * payloads concatenated in chunk order (Bitmap payloads padded/aligned when copied)
 * ```
 *
 * Designed for zero-allocation hot filter intersections (`and`, `or`, `andNot`), O(1) `has()`,
 * O(1) `cardinality()`, dense `Uint32Array` export for `order.<field>` walks, and fast set-bit iteration.
 *
 * @module
 */
import { readU16, readU32 } from '../bytes.js';

export const CONTAINER_ARRAY = 0;
export const CONTAINER_BITMAP = 1;
export const CONTAINER_RUN = 2;

const BITMAP_WORDS = 2048;
const BITMAP_BYTES = 8192;
const ARRAY_MAX_CARD = 4096;

/** Fast 32-bit SWAR population count. */
export function popcount32(x: number): number {
  x = x - ((x >>> 1) & 0x55555555);
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

/** Trailing zero count for a non-zero 32-bit integer (`0..31`). */
export const ctz32 = (x: number): number => 31 - Math.clz32(x & -x);

export type RoaringContainer =
  | { type: typeof CONTAINER_ARRAY; card: number; data: Uint16Array }
  | { type: typeof CONTAINER_BITMAP; card: number; data: Uint32Array }
  | { type: typeof CONTAINER_RUN; card: number; data: Uint16Array }; // pairs [start, lenMinus1, ...]

export interface RoaringChunk {
  key: number;
  container: RoaringContainer;
}

/** Counts contiguous runs in a sorted `Uint16Array` of length `len > 0`. */
function countRunsArray(arr: Uint16Array, len: number): number {
  let runs = 1;
  let prev = arr[0]!;
  for (let i = 1; i < len; i++) {
    const v = arr[i]!;
    if (v !== prev + 1) runs++;
    prev = v;
  }
  return runs;
}

/** Encodes a sorted `Uint16Array` of length `len > 0` into run pairs `[start, lenMinus1, ...]`. */
function arrayToRuns(arr: Uint16Array, len: number, nRuns: number): Uint16Array {
  const out = new Uint16Array(nRuns * 2);
  let p = 0;
  let start = arr[0]!;
  let prev = start;
  for (let i = 1; i < len; i++) {
    const v = arr[i]!;
    if (v === prev + 1) {
      prev = v;
    } else {
      out[p++] = start;
      out[p++] = prev - start;
      start = v;
      prev = v;
    }
  }
  out[p++] = start;
  out[p] = prev - start;
  return out;
}

/** Converts a bitmap container into an array container (when `card < ARRAY_MAX_CARD`). */
function bitmapToArray(bits: Uint32Array, card: number): Uint16Array {
  const out = new Uint16Array(card);
  let p = 0;
  for (let w = 0; w < BITMAP_WORDS; w++) {
    let word = bits[w]!;
    if (!word) continue;
    const base = w << 5;
    while (word) {
      const bit = ctz32(word);
      out[p++] = base + bit;
      word &= word - 1;
    }
  }
  return out;
}

/** Materializes any container into a `Uint32Array(2048)` bitmap (writing into `dst` if provided). */
function containerToBitmap(c: RoaringContainer, dst = new Uint32Array(BITMAP_WORDS)): Uint32Array {
  dst.fill(0);
  if (c.type === CONTAINER_BITMAP) {
    dst.set(c.data);
  } else if (c.type === CONTAINER_ARRAY) {
    const a = c.data;
    for (let i = 0; i < c.card; i++) {
      const v = a[i]!;
      dst[v >>> 5]! |= 1 << (v & 31);
    }
  } else {
    const r = c.data;
    for (let i = 0; i < r.length; i += 2) {
      setBitmapRange(dst, r[i]!, r[i]! + r[i + 1]!);
    }
  }
  return dst;
}

/** Sets all bits in `[lo, hi]` inclusive in a 2048-word bitmap. */
function setBitmapRange(bits: Uint32Array, lo: number, hi: number): void {
  const w0 = lo >>> 5;
  const w1 = hi >>> 5;
  const m0 = 0xffffffff << (lo & 31);
  const m1 = 0xffffffff >>> (31 - (hi & 31));
  if (w0 === w1) {
    bits[w0]! |= (m0 & m1) >>> 0;
    return;
  }
  bits[w0]! |= m0 >>> 0;
  for (let w = w0 + 1; w < w1; w++) bits[w] = 0xffffffff;
  bits[w1]! |= m1 >>> 0;
}

/** Clears all bits in `[lo, hi]` inclusive in a 2048-word bitmap. */
function clearBitmapRange(bits: Uint32Array, lo: number, hi: number): void {
  const w0 = lo >>> 5;
  const w1 = hi >>> 5;
  const m0 = 0xffffffff << (lo & 31);
  const m1 = 0xffffffff >>> (31 - (hi & 31));
  if (w0 === w1) {
    bits[w0]! &= ~(m0 & m1);
    return;
  }
  bits[w0]! &= ~m0;
  for (let w = w0 + 1; w < w1; w++) bits[w] = 0;
  bits[w1]! &= ~m1;
}

/** Picks optimal container (Run vs Array vs Bitmap) from a non-empty bitmap + known cardinality. */
function optimizeBitmap(bits: Uint32Array, card: number): RoaringContainer {
  if (card === 65536) return { type: CONTAINER_RUN, card: 65536, data: new Uint16Array([0, 65535]) };
  if (card < ARRAY_MAX_CARD) {
    const arr = bitmapToArray(bits, card);
    const runs = countRunsArray(arr, card);
    if (runs * 4 < card * 2) return { type: CONTAINER_RUN, card, data: arrayToRuns(arr, card, runs) };
    return { type: CONTAINER_ARRAY, card, data: arr };
  }
  return { type: CONTAINER_BITMAP, card, data: bits };
}

/** Picks optimal container (Run vs Array) from a sorted non-empty `Uint16Array` slice. */
function optimizeArray(arr: Uint16Array, card: number): RoaringContainer {
  const runs = countRunsArray(arr, card);
  if (runs * 4 < card * 2) return { type: CONTAINER_RUN, card, data: arrayToRuns(arr, card, runs) };
  return { type: CONTAINER_ARRAY, card, data: arr.length === card ? arr : arr.slice(0, card) };
}

function containerHas(c: RoaringContainer, low: number): boolean {
  if (c.type === CONTAINER_BITMAP) {
    return (c.data[low >>> 5]! & (1 << (low & 31))) !== 0;
  }
  if (c.type === CONTAINER_ARRAY) {
    const a = c.data;
    let lo = 0;
    let hi = c.card - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const v = a[mid]!;
      if (v === low) return true;
      if (v < low) lo = mid + 1;
      else hi = mid - 1;
    }
    return false;
  }
  // Run container: binary search on start values
  const r = c.data;
  let lo = 0;
  let hi = (r.length >>> 1) - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const start = r[mid << 1]!;
    const end = start + r[(mid << 1) + 1]!;
    if (low < start) hi = mid - 1;
    else if (low > end) lo = mid + 1;
    else return true;
  }
  return false;
}

function containerAnd(a: RoaringContainer, b: RoaringContainer): RoaringContainer | null {
  // Bitmap & Bitmap: tight 2048-word bitwise AND + SWAR popcount
  if (a.type === CONTAINER_BITMAP && b.type === CONTAINER_BITMAP) {
    const out = new Uint32Array(BITMAP_WORDS);
    const ad = a.data;
    const bd = b.data;
    let card = 0;
    for (let w = 0; w < BITMAP_WORDS; w++) {
      const v = (ad[w]! & bd[w]!) >>> 0;
      out[w] = v;
      if (v) card += popcount32(v);
    }
    return card === 0 ? null : optimizeBitmap(out, card);
  }
  // Array & Array: two-pointer intersection
  if (a.type === CONTAINER_ARRAY && b.type === CONTAINER_ARRAY) {
    const ad = a.data;
    const bd = b.data;
    const out = new Uint16Array(Math.min(a.card, b.card));
    let i = 0;
    let j = 0;
    let k = 0;
    while (i < a.card && j < b.card) {
      const x = ad[i]!;
      const y = bd[j]!;
      if (x === y) {
        out[k++] = x;
        i++;
        j++;
      } else if (x < y) i++;
      else j++;
    }
    return k === 0 ? null : optimizeArray(out, k);
  }
  // Array & (Bitmap | Run): O(array.card) probe
  if (a.type === CONTAINER_ARRAY || b.type === CONTAINER_ARRAY) {
    const arr = a.type === CONTAINER_ARRAY ? a : (b as Extract<RoaringContainer, { type: typeof CONTAINER_ARRAY }>);
    const other = a.type === CONTAINER_ARRAY ? b : a;
    const out = new Uint16Array(arr.card);
    const ad = arr.data;
    let k = 0;
    if (other.type === CONTAINER_BITMAP) {
      const bits = other.data;
      for (let i = 0; i < arr.card; i++) {
        const v = ad[i]!;
        if (bits[v >>> 5]! & (1 << (v & 31))) out[k++] = v;
      }
    } else {
      for (let i = 0; i < arr.card; i++) {
        const v = ad[i]!;
        if (containerHas(other, v)) out[k++] = v;
      }
    }
    return k === 0 ? null : optimizeArray(out, k);
  }
  // Run & Run: two-pointer interval intersection
  if (a.type === CONTAINER_RUN && b.type === CONTAINER_RUN) {
    const ar = a.data;
    const br = b.data;
    const runs: number[] = [];
    let i = 0;
    let j = 0;
    let card = 0;
    while (i < ar.length && j < br.length) {
      const a0 = ar[i]!;
      const a1 = a0 + ar[i + 1]!;
      const b0 = br[j]!;
      const b1 = b0 + br[j + 1]!;
      const lo = a0 > b0 ? a0 : b0;
      const hi = a1 < b1 ? a1 : b1;
      if (lo <= hi) {
        runs.push(lo, hi - lo);
        card += hi - lo + 1;
      }
      if (a1 < b1) i += 2;
      else j += 2;
    }
    if (card === 0) return null;
    if (runs.length * 2 < Math.min(card * 2, BITMAP_BYTES)) {
      return { type: CONTAINER_RUN, card, data: Uint16Array.from(runs) };
    }
    const bits = containerToBitmap({ type: CONTAINER_RUN, card, data: Uint16Array.from(runs) });
    return optimizeBitmap(bits, card);
  }
  // Bitmap & Run
  const bmp = a.type === CONTAINER_BITMAP ? a : (b as Extract<RoaringContainer, { type: typeof CONTAINER_BITMAP }>);
  const run = a.type === CONTAINER_RUN ? a : (b as Extract<RoaringContainer, { type: typeof CONTAINER_RUN }>);
  const out = new Uint32Array(BITMAP_WORDS);
  const r = run.data;
  for (let i = 0; i < r.length; i += 2) setBitmapRange(out, r[i]!, r[i]! + r[i + 1]!);
  const bd = bmp.data;
  let card = 0;
  for (let w = 0; w < BITMAP_WORDS; w++) {
    const v = (out[w]! & bd[w]!) >>> 0;
    out[w] = v;
    if (v) card += popcount32(v);
  }
  return card === 0 ? null : optimizeBitmap(out, card);
}

function containerOr(a: RoaringContainer, b: RoaringContainer): RoaringContainer {
  if (a.type === CONTAINER_ARRAY && b.type === CONTAINER_ARRAY && a.card + b.card < ARRAY_MAX_CARD) {
    const out = new Uint16Array(a.card + b.card);
    const ad = a.data;
    const bd = b.data;
    let i = 0;
    let j = 0;
    let k = 0;
    while (i < a.card && j < b.card) {
      const x = ad[i]!;
      const y = bd[j]!;
      if (x === y) {
        out[k++] = x;
        i++;
        j++;
      } else if (x < y) {
        out[k++] = x;
        i++;
      } else {
        out[k++] = y;
        j++;
      }
    }
    while (i < a.card) out[k++] = ad[i++]!;
    while (j < b.card) out[k++] = bd[j++]!;
    return optimizeArray(out, k);
  }
  const bits = containerToBitmap(a);
  if (b.type === CONTAINER_BITMAP) {
    const bd = b.data;
    for (let w = 0; w < BITMAP_WORDS; w++) bits[w] = (bits[w]! | bd[w]!) >>> 0;
  } else if (b.type === CONTAINER_ARRAY) {
    const bd = b.data;
    for (let i = 0; i < b.card; i++) {
      const v = bd[i]!;
      bits[v >>> 5]! |= 1 << (v & 31);
    }
  } else {
    const br = b.data;
    for (let i = 0; i < br.length; i += 2) setBitmapRange(bits, br[i]!, br[i]! + br[i + 1]!);
  }
  let card = 0;
  for (let w = 0; w < BITMAP_WORDS; w++) {
    const v = bits[w]!;
    if (v) card += popcount32(v);
  }
  return optimizeBitmap(bits, card);
}

function containerAndNot(a: RoaringContainer, b: RoaringContainer): RoaringContainer | null {
  if (a.type === CONTAINER_ARRAY) {
    const ad = a.data;
    const out = new Uint16Array(a.card);
    let k = 0;
    for (let i = 0; i < a.card; i++) {
      const v = ad[i]!;
      if (!containerHas(b, v)) out[k++] = v;
    }
    return k === 0 ? null : optimizeArray(out, k);
  }
  const bits = containerToBitmap(a);
  if (b.type === CONTAINER_BITMAP) {
    const bd = b.data;
    for (let w = 0; w < BITMAP_WORDS; w++) bits[w] = (bits[w]! & ~bd[w]!) >>> 0;
  } else if (b.type === CONTAINER_ARRAY) {
    const bd = b.data;
    for (let i = 0; i < b.card; i++) {
      const v = bd[i]!;
      bits[v >>> 5]! &= ~(1 << (v & 31));
    }
  } else {
    const br = b.data;
    for (let i = 0; i < br.length; i += 2) clearBitmapRange(bits, br[i]!, br[i]! + br[i + 1]!);
  }
  let card = 0;
  for (let w = 0; w < BITMAP_WORDS; w++) {
    const v = bits[w]!;
    if (v) card += popcount32(v);
  }
  return card === 0 ? null : optimizeBitmap(bits, card);
}

/**
 * Immutable Roaring Bitmap over 32-bit docIDs (`0 .. 2^31 - 1`).
 */
export class RoaringBitmap {
  static readonly EMPTY = new RoaringBitmap([], 0);

  constructor(
    readonly chunks: readonly RoaringChunk[],
    private readonly card: number,
  ) {}

  get isEmpty(): boolean {
    return this.card === 0;
  }

  cardinality(): number {
    return this.card;
  }

  /** Builds a compressed RoaringBitmap from strictly ascending (or non-decreasing, deduped) 32-bit docIDs. */
  static fromSorted(docIds: ArrayLike<number>): RoaringBitmap {
    const n = docIds.length;
    if (n === 0) return RoaringBitmap.EMPTY;
    const chunks: RoaringChunk[] = [];
    let total = 0;
    let i = 0;
    const scratchArr = new Uint16Array(ARRAY_MAX_CARD);
    while (i < n) {
      const key = docIds[i]! >>> 16;
      const start = i;
      let count = 0;
      let prev = -1;
      // Count distinct entries in this 65,536-doc chunk
      let j = i;
      while (j < n && docIds[j]! >>> 16 === key) {
        const low = docIds[j]! & 0xffff;
        if (low !== prev) {
          if (count < ARRAY_MAX_CARD) scratchArr[count] = low;
          count++;
          prev = low;
        }
        j++;
      }
      let container: RoaringContainer;
      if (count < ARRAY_MAX_CARD) {
        container = optimizeArray(scratchArr, count);
      } else {
        const bits = new Uint32Array(BITMAP_WORDS);
        for (let k = start; k < j; k++) {
          const low = docIds[k]! & 0xffff;
          bits[low >>> 5]! |= 1 << (low & 31);
        }
        // Check if run-encoding beats 8 KiB bitmap (e.g. contiguous spans of ≥ 4096 docs)
        if (count === 65536) {
          container = { type: CONTAINER_RUN, card: 65536, data: new Uint16Array([0, 65535]) };
        } else {
          // Count runs in bitmap cheaply; if < 2048 runs (4 * runs < 8192), run container is smaller!
          let runs = 0;
          let inRun = false;
          for (let w = 0; w < BITMAP_WORDS && runs < 2048; w++) {
            const word = bits[w]!;
            if (word === 0) {
              inRun = false;
              continue;
            }
            if (word === 0xffffffff) {
              if (!inRun) {
                runs++;
                inRun = true;
              }
              continue;
            }
            for (let b = 0; b < 32; b++) {
              const set = (word & (1 << b)) !== 0;
              if (set && !inRun) {
                runs++;
                inRun = true;
              } else if (!set) inRun = false;
            }
          }
          if (runs < 2048) {
            const rdata = new Uint16Array(runs * 2);
            let rp = 0;
            let rStart = -1;
            for (let w = 0; w < BITMAP_WORDS; w++) {
              const word = bits[w]!;
              if (word === 0) {
                if (rStart >= 0) {
                  rdata[rp++] = rStart;
                  rdata[rp++] = (w << 5) - 1 - rStart;
                  rStart = -1;
                }
                continue;
              }
              if (word === 0xffffffff) {
                if (rStart < 0) rStart = w << 5;
                continue;
              }
              const base = w << 5;
              for (let b = 0; b < 32; b++) {
                const set = (word & (1 << b)) !== 0;
                if (set && rStart < 0) rStart = base + b;
                else if (!set && rStart >= 0) {
                  rdata[rp++] = rStart;
                  rdata[rp++] = base + b - 1 - rStart;
                  rStart = -1;
                }
              }
            }
            if (rStart >= 0) {
              rdata[rp++] = rStart;
              rdata[rp] = 65535 - rStart;
            }
            container = { type: CONTAINER_RUN, card: count, data: rdata };
          } else {
            container = { type: CONTAINER_BITMAP, card: count, data: bits };
          }
        }
      }
      chunks.push({ key, container });
      total += count;
      i = j;
    }
    return new RoaringBitmap(chunks, total);
  }

  /** Builds a RoaringBitmap containing all docs `[0, nDocs)` in O(ceil(nDocs / 65536)) time and ~8 bytes/chunk. */
  static fullRange(nDocs: number): RoaringBitmap {
    if (nDocs <= 0) return RoaringBitmap.EMPTY;
    const chunks: RoaringChunk[] = [];
    let rem = nDocs;
    let key = 0;
    while (rem > 0) {
      const take = rem >= 65536 ? 65536 : rem;
      chunks.push({ key, container: { type: CONTAINER_RUN, card: take, data: new Uint16Array([0, take - 1]) } });
      rem -= take;
      key++;
    }
    return new RoaringBitmap(chunks, nDocs);
  }

  /** Serializes to compact binary wire format. */
  encode(): Uint8Array {
    const n = this.chunks.length;
    let payloadBytes = 0;
    for (let i = 0; i < n; i++) payloadBytes += this.chunks[i]!.container.data.byteLength;
    const out = new Uint8Array(6 + n * 8 + payloadBytes);
    const dv = new DataView(out.buffer);
    dv.setUint16(0, n, true);
    dv.setUint32(2, this.card >>> 0, true);
    let dirPos = 6;
    let dataPos = 6 + n * 8;
    for (let i = 0; i < n; i++) {
      const ch = this.chunks[i]!;
      const c = ch.container;
      const bytes = new Uint8Array(c.data.buffer, c.data.byteOffset, c.data.byteLength);
      dv.setUint16(dirPos, ch.key, true);
      out[dirPos + 2] = c.type;
      out[dirPos + 3] = 0;
      dv.setUint16(dirPos + 4, c.card - 1, true);
      dv.setUint16(dirPos + 6, bytes.length, true);
      dirPos += 8;
      out.set(bytes, dataPos);
      dataPos += bytes.length;
    }
    return out;
  }

  /** Decodes from binary wire format (alignment-safe, zero-copy when buffer offset is aligned). */
  static decode(buf: Uint8Array, offset = 0): RoaringBitmap {
    const n = readU16(buf, offset);
    const totalCard = readU32(buf, offset + 2);
    if (n === 0) return RoaringBitmap.EMPTY;
    const chunks: RoaringChunk[] = new Array(n);
    let dirPos = offset + 6;
    let dataPos = offset + 6 + n * 8;
    for (let i = 0; i < n; i++) {
      const key = readU16(buf, dirPos);
      const type = buf[dirPos + 2]!;
      const card = readU16(buf, dirPos + 4) + 1;
      const dataLen = readU16(buf, dirPos + 6);
      dirPos += 8;
      const absOff = buf.byteOffset + dataPos;
      let container: RoaringContainer;
      if (type === CONTAINER_BITMAP) {
        const data =
          (absOff & 3) === 0
            ? new Uint32Array(buf.buffer, absOff, BITMAP_WORDS)
            : new Uint32Array(buf.slice(dataPos, dataPos + BITMAP_BYTES).buffer);
        container = { type: CONTAINER_BITMAP, card, data };
      } else if (type === CONTAINER_ARRAY) {
        const data =
          (absOff & 1) === 0
            ? new Uint16Array(buf.buffer, absOff, dataLen >>> 1)
            : new Uint16Array(buf.slice(dataPos, dataPos + dataLen).buffer);
        container = { type: CONTAINER_ARRAY, card, data };
      } else {
        const data =
          (absOff & 1) === 0
            ? new Uint16Array(buf.buffer, absOff, dataLen >>> 1)
            : new Uint16Array(buf.slice(dataPos, dataPos + dataLen).buffer);
        container = { type: CONTAINER_RUN, card, data };
      }
      chunks[i] = { key, container };
      dataPos += dataLen;
    }
    return new RoaringBitmap(chunks, totalCard);
  }

  /** O(log chunks) membership test. */
  has(docId: number): boolean {
    if (docId < 0 || this.card === 0) return false;
    const key = docId >>> 16;
    let lo = 0;
    let hi = this.chunks.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const k = this.chunks[mid]!.key;
      if (k === key) return containerHas(this.chunks[mid]!.container, docId & 0xffff);
      if (k < key) lo = mid + 1;
      else hi = mid - 1;
    }
    return false;
  }

  /** Intersection (`this & other`). */
  and(other: RoaringBitmap): RoaringBitmap {
    if (this.card === 0 || other.card === 0) return RoaringBitmap.EMPTY;
    const a = this.chunks;
    const b = other.chunks;
    const out: RoaringChunk[] = [];
    let i = 0;
    let j = 0;
    let total = 0;
    while (i < a.length && j < b.length) {
      const ak = a[i]!.key;
      const bk = b[j]!.key;
      if (ak === bk) {
        const c = containerAnd(a[i]!.container, b[j]!.container);
        if (c) {
          out.push({ key: ak, container: c });
          total += c.card;
        }
        i++;
        j++;
      } else if (ak < bk) i++;
      else j++;
    }
    return total === 0 ? RoaringBitmap.EMPTY : new RoaringBitmap(out, total);
  }

  /** Union (`this | other`). */
  or(other: RoaringBitmap): RoaringBitmap {
    if (this.card === 0) return other;
    if (other.card === 0) return this;
    const a = this.chunks;
    const b = other.chunks;
    const out: RoaringChunk[] = [];
    let i = 0;
    let j = 0;
    let total = 0;
    while (i < a.length && j < b.length) {
      const ak = a[i]!.key;
      const bk = b[j]!.key;
      if (ak === bk) {
        const c = containerOr(a[i]!.container, b[j]!.container);
        out.push({ key: ak, container: c });
        total += c.card;
        i++;
        j++;
      } else if (ak < bk) {
        out.push(a[i]!);
        total += a[i]!.container.card;
        i++;
      } else {
        out.push(b[j]!);
        total += b[j]!.container.card;
        j++;
      }
    }
    while (i < a.length) {
      out.push(a[i]!);
      total += a[i]!.container.card;
      i++;
    }
    while (j < b.length) {
      out.push(b[j]!);
      total += b[j]!.container.card;
      j++;
    }
    return new RoaringBitmap(out, total);
  }

  /** Difference (`this \ other`). */
  andNot(other: RoaringBitmap): RoaringBitmap {
    if (this.card === 0 || other.card === 0) return this;
    const a = this.chunks;
    const b = other.chunks;
    const out: RoaringChunk[] = [];
    let i = 0;
    let j = 0;
    let total = 0;
    while (i < a.length && j < b.length) {
      const ak = a[i]!.key;
      const bk = b[j]!.key;
      if (ak === bk) {
        const c = containerAndNot(a[i]!.container, b[j]!.container);
        if (c) {
          out.push({ key: ak, container: c });
          total += c.card;
        }
        i++;
        j++;
      } else if (ak < bk) {
        out.push(a[i]!);
        total += a[i]!.container.card;
        i++;
      } else j++;
    }
    while (i < a.length) {
      out.push(a[i]!);
      total += a[i]!.container.card;
      i++;
    }
    return total === 0 ? RoaringBitmap.EMPTY : new RoaringBitmap(out, total);
  }

  /** Intersects a list of bitmaps starting from the smallest cardinality first. */
  static andAll(list: readonly RoaringBitmap[]): RoaringBitmap {
    if (list.length === 0) return RoaringBitmap.EMPTY;
    if (list.length === 1) return list[0]!;
    const sorted = [...list].sort((a, b) => a.card - b.card);
    let acc = sorted[0]!;
    for (let i = 1; i < sorted.length && acc.card > 0; i++) acc = acc.and(sorted[i]!);
    return acc;
  }

  /** Unions a list of bitmaps. */
  static orAll(list: readonly RoaringBitmap[]): RoaringBitmap {
    if (list.length === 0) return RoaringBitmap.EMPTY;
    let acc = list[0]!;
    for (let i = 1; i < list.length; i++) acc = acc.or(list[i]!);
    return acc;
  }

  /**
   * Materializes into a flat `Uint32Array(ceil(nDocs / 32))` dense bitset for O(1) bit checks during sorted
   * `order.<field>` walks. Pass a reusable `out` buffer for zero allocations.
   */
  toDenseBitset(nDocs: number, out?: Uint32Array): Uint32Array {
    const words = (nDocs + 31) >>> 5;
    const dst = out && out.length >= words ? out : new Uint32Array(words);
    dst.fill(0, 0, words);
    for (let ci = 0; ci < this.chunks.length; ci++) {
      const ch = this.chunks[ci]!;
      const baseWord = ch.key << 11; // key * 2048 words
      if (baseWord >= words) break;
      const c = ch.container;
      if (c.type === CONTAINER_BITMAP) {
        const take = Math.min(BITMAP_WORDS, words - baseWord);
        dst.set(c.data.subarray(0, take), baseWord);
      } else if (c.type === CONTAINER_ARRAY) {
        const a = c.data;
        for (let i = 0; i < c.card; i++) {
          const v = a[i]!;
          const doc = (ch.key << 16) | v;
          if (doc >= nDocs) break;
          dst[doc >>> 5]! |= 1 << (doc & 31);
        }
      } else {
        const r = c.data;
        for (let i = 0; i < r.length; i += 2) {
          const lo = (ch.key << 16) | r[i]!;
          if (lo >= nDocs) break;
          const hi = Math.min(nDocs - 1, lo + r[i + 1]!);
          const w0 = lo >>> 5;
          const w1 = hi >>> 5;
          const m0 = 0xffffffff << (lo & 31);
          const m1 = 0xffffffff >>> (31 - (hi & 31));
          if (w0 === w1) dst[w0]! |= (m0 & m1) >>> 0;
          else {
            dst[w0]! |= m0 >>> 0;
            for (let w = w0 + 1; w < w1; w++) dst[w] = 0xffffffff;
            dst[w1]! |= m1 >>> 0;
          }
        }
      }
    }
    return dst;
  }

  /**
   * Iterates every set docID in ascending order. Return `false` from `fn` to stop early.
   */
  forEach(fn: (docId: number) => void | boolean): void {
    for (let ci = 0; ci < this.chunks.length; ci++) {
      const ch = this.chunks[ci]!;
      const base = ch.key << 16;
      const c = ch.container;
      if (c.type === CONTAINER_ARRAY) {
        const a = c.data;
        for (let i = 0; i < c.card; i++) {
          if (fn(base | a[i]!) === false) return;
        }
      } else if (c.type === CONTAINER_BITMAP) {
        const bits = c.data;
        for (let w = 0; w < BITMAP_WORDS; w++) {
          let word = bits[w]!;
          if (!word) continue;
          const wb = base | (w << 5);
          while (word) {
            const bit = ctz32(word);
            if (fn(wb | bit) === false) return;
            word &= word - 1;
          }
        }
      } else {
        const r = c.data;
        for (let i = 0; i < r.length; i += 2) {
          const s = base | r[i]!;
          const e = s + r[i + 1]!;
          for (let d = s; d <= e; d++) {
            if (fn(d) === false) return;
          }
        }
      }
    }
  }

  /** Returns the smallest set docID `>= fromDocId`, or `-1` if none exists. */
  nextSetBit(fromDocId: number): number {
    if (this.card === 0) return -1;
    const from = fromDocId < 0 ? 0 : fromDocId;
    const key = from >>> 16;
    const low = from & 0xffff;
    // Binary search for first chunk with chunk.key >= key
    let lo = 0;
    let hi = this.chunks.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.chunks[mid]!.key < key) lo = mid + 1;
      else hi = mid;
    }
    for (let ci = lo; ci < this.chunks.length; ci++) {
      const ch = this.chunks[ci]!;
      const minLow = ch.key === key ? low : 0;
      const c = ch.container;
      if (c.type === CONTAINER_ARRAY) {
        const a = c.data;
        let al = 0;
        let ah = c.card;
        while (al < ah) {
          const mid = (al + ah) >>> 1;
          if (a[mid]! < minLow) al = mid + 1;
          else ah = mid;
        }
        if (al < c.card) return (ch.key << 16) | a[al]!;
      } else if (c.type === CONTAINER_BITMAP) {
        const bits = c.data;
        const w0 = minLow >>> 5;
        const firstWord = (bits[w0]! & (0xffffffff << (minLow & 31))) >>> 0;
        if (firstWord) return (ch.key << 16) | (w0 << 5) | ctz32(firstWord);
        for (let w = w0 + 1; w < BITMAP_WORDS; w++) {
          const word = bits[w]!;
          if (word) return (ch.key << 16) | (w << 5) | ctz32(word);
        }
      } else {
        const r = c.data;
        const nRuns = r.length >>> 1;
        let rl = 0;
        let rh = nRuns;
        while (rl < rh) {
          const mid = (rl + rh) >>> 1;
          const end = r[mid << 1]! + r[(mid << 1) + 1]!;
          if (end < minLow) rl = mid + 1;
          else rh = mid;
        }
        if (rl < nRuns) {
          const start = r[rl << 1]!;
          return (ch.key << 16) | (start > minLow ? start : minLow);
        }
      }
    }
    return -1;
  }

  /** Copies all set docIDs in `[fromDoc, toDoc]` inclusive into `out` (returns count written). */
  fillRange(fromDoc: number, toDoc: number, out: Int32Array): number {
    if (this.card === 0 || fromDoc > toDoc) return 0;
    let count = 0;
    const maxOut = out.length;
    const startKey = fromDoc >>> 16;
    const endKey = toDoc >>> 16;
    let lo = 0;
    let hi = this.chunks.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.chunks[mid]!.key < startKey) lo = mid + 1;
      else hi = mid;
    }
    for (let ci = lo; ci < this.chunks.length && count < maxOut; ci++) {
      const ch = this.chunks[ci]!;
      if (ch.key > endKey) break;
      const base = ch.key << 16;
      const minLow = ch.key === startKey ? fromDoc & 0xffff : 0;
      const maxLow = ch.key === endKey ? toDoc & 0xffff : 0xffff;
      const c = ch.container;
      if (c.type === CONTAINER_ARRAY) {
        const a = c.data;
        let al = 0;
        let ah = c.card;
        while (al < ah) {
          const mid = (al + ah) >>> 1;
          if (a[mid]! < minLow) al = mid + 1;
          else ah = mid;
        }
        for (let i = al; i < c.card && count < maxOut; i++) {
          const v = a[i]!;
          if (v > maxLow) break;
          out[count++] = base | v;
        }
      } else if (c.type === CONTAINER_BITMAP) {
        const bits = c.data;
        const wStart = minLow >>> 5;
        const wEnd = maxLow >>> 5;
        for (let w = wStart; w <= wEnd && count < maxOut; w++) {
          let word = bits[w]!;
          if (!word) continue;
          if (w === wStart) word = (word & (0xffffffff << (minLow & 31))) >>> 0;
          if (w === wEnd) word = (word & (0xffffffff >>> (31 - (maxLow & 31)))) >>> 0;
          const wb = base | (w << 5);
          while (word && count < maxOut) {
            const bit = ctz32(word);
            out[count++] = wb | bit;
            word &= word - 1;
          }
        }
      } else {
        const r = c.data;
        for (let i = 0; i < r.length && count < maxOut; i += 2) {
          const s = r[i]!;
          const e = s + r[i + 1]!;
          if (e < minLow) continue;
          if (s > maxLow) break;
          const d0 = s > minLow ? s : minLow;
          const d1 = e < maxLow ? e : maxLow;
          for (let d = d0; d <= d1 && count < maxOut; d++) out[count++] = base | d;
        }
      }
    }
    return count;
  }

  /** Converts all set docIDs to an array (for tests & small sets). */
  toArray(): number[] {
    const out = new Array<number>(this.card);
    let i = 0;
    this.forEach((d) => {
      out[i++] = d;
    });
    return out;
  }
}
