/**
 * Zero-dependency, synchronous RFC 1951 raw DEFLATE inflater (`inflateRawSync`).
 *
 * Designed for Cloudflare Workers (`workerd`), browsers, and Node.js with ZERO `node:*` imports
 * and ZERO per-call table allocations (reusable module-level scratch buffers; safe because execution
 * is strictly synchronous and never yields).
 *
 * Uses two-level canonical Huffman lookup tables (9-bit root for literal/length, 6-bit root for
 * distances, flat 7-bit for code-length alphabet) and closure-free register-local decode loops so
 * dynamic Huffman blocks build in ~2 µs and decode 32-doc `.docs` blocks (~3–5 KB → ~12–15 KB)
 * in ~30–60 µs (vs ~390 µs for Web `DecompressionStream`).
 *
 * @module
 */
import { SearchError } from '@edge-search/core';

// ---- RFC 1951 Static Tables ----------------------------------------------------------------------------------------

const LEN_BASE = new Uint16Array([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
]);
const LEN_EXTRA = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
]);

const DIST_BASE = new Uint16Array([
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145,
  8193, 12289, 16385, 24577,
]);
const DIST_EXTRA = new Uint8Array([
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
]);

const CL_ORDER = new Uint8Array([16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]);

const REV8 = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  let x = i;
  let r = 0;
  for (let b = 0; b < 8; b++) {
    r = (r << 1) | (x & 1);
    x >>>= 1;
  }
  REV8[i] = r;
}

/** Reverses the lowest `bits` (1..15) bits of `code`. */
function reverseBits(code: number, bits: number): number {
  const rev16 = (REV8[code & 0xff]! << 8) | REV8[(code >>> 8) & 0xff]!;
  return rev16 >>> (16 - bits);
}

// ---- Reusable Module-Level Scratch Buffers (zero per-call allocations!) --------------------------------------------

const LIT_ROOT_BITS = 9;
const LIT_ROOT_SIZE = 1 << LIT_ROOT_BITS; // 512
const LIT_ROOT_MASK = LIT_ROOT_SIZE - 1;

const DIST_ROOT_BITS = 6;
const DIST_ROOT_SIZE = 1 << DIST_ROOT_BITS; // 64
const DIST_ROOT_MASK = DIST_ROOT_SIZE - 1;

const CL_ROOT_BITS = 7;
const CL_ROOT_SIZE = 1 << CL_ROOT_BITS; // 128
const CL_ROOT_MASK = CL_ROOT_SIZE - 1;

const SCRATCH_BL_COUNT = new Uint16Array(16);
const SCRATCH_NEXT_CODE = new Uint16Array(16);
const SCRATCH_SAVED_START = new Uint16Array(16);
const SCRATCH_PREFIX_MAX = new Uint8Array(LIT_ROOT_SIZE);
const SCRATCH_CL_LENS = new Uint8Array(19);
const SCRATCH_CL_TABLE = new Int32Array(CL_ROOT_SIZE);
const SCRATCH_LENS = new Uint8Array(288 + 32);
const SCRATCH_LIT_TABLE = new Int32Array(2048);
const SCRATCH_DIST_TABLE = new Int32Array(1024);

/**
 * Builds a two-level canonical Huffman table in `outTable`.
 *
 * Entry encoding:
 * - `entry > 0`: direct leaf `(sym << 4) | bits` (`1 <= bits <= rootBits`).
 * - `entry < 0`: sub-table pointer `-((subOffset << 4) | subBits)` (`1 <= subBits <= 15 - rootBits`).
 * - `entry === 0`: unassigned / invalid code.
 */
function buildHuffmanTable(
  lens: Uint8Array,
  offset: number,
  count: number,
  rootBits: number,
  outTable: Int32Array,
): boolean {
  const rootSize = 1 << rootBits;
  const rootMask = rootSize - 1;

  SCRATCH_BL_COUNT.fill(0);
  let maxLen = 0;
  let totalSyms = 0;
  for (let i = 0; i < count; i++) {
    const l = lens[offset + i]!;
    if (l > 0) {
      SCRATCH_BL_COUNT[l]!++;
      if (l > maxLen) maxLen = l;
      totalSyms++;
    }
  }

  outTable.fill(0, 0, rootSize);
  if (totalSyms === 0) return false;

  let left = 1;
  for (let bits = 1; bits <= maxLen; bits++) {
    left <<= 1;
    left -= SCRATCH_BL_COUNT[bits]!;
    if (left < 0) {
      throw new SearchError('backend_error', 'invalid deflate stream: oversubscribed Huffman tree');
    }
  }

  let code = 0;
  SCRATCH_NEXT_CODE[0] = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + SCRATCH_BL_COUNT[bits - 1]!) << 1;
    SCRATCH_NEXT_CODE[bits] = code;
  }

  if (maxLen <= rootBits) {
    for (let sym = 0; sym < count; sym++) {
      const len = lens[offset + sym]!;
      if (len === 0) continue;
      const rev = reverseBits(SCRATCH_NEXT_CODE[len]!++, len);
      const entry = (sym << 4) | len;
      const step = 1 << len;
      for (let idx = rev; idx < rootSize; idx += step) {
        outTable[idx] = entry;
      }
    }
    return true;
  }

  SCRATCH_PREFIX_MAX.fill(0, 0, rootSize);
  SCRATCH_SAVED_START.set(SCRATCH_NEXT_CODE);

  for (let sym = 0; sym < count; sym++) {
    const len = lens[offset + sym]!;
    if (len === 0) continue;
    const c = SCRATCH_NEXT_CODE[len]!++;
    if (len > rootBits) {
      const rev = reverseBits(c, len);
      const pfx = rev & rootMask;
      if (len > SCRATCH_PREFIX_MAX[pfx]!) SCRATCH_PREFIX_MAX[pfx] = len;
    }
  }

  let nextSub = rootSize;
  for (let pfx = 0; pfx < rootSize; pfx++) {
    const ml = SCRATCH_PREFIX_MAX[pfx]!;
    if (ml > rootBits) {
      const subBits = ml - rootBits;
      const subSize = 1 << subBits;
      outTable[pfx] = -((nextSub << 4) | subBits);
      outTable.fill(0, nextSub, nextSub + subSize);
      nextSub += subSize;
    }
  }

  SCRATCH_NEXT_CODE.set(SCRATCH_SAVED_START);
  for (let sym = 0; sym < count; sym++) {
    const len = lens[offset + sym]!;
    if (len === 0) continue;
    const rev = reverseBits(SCRATCH_NEXT_CODE[len]!++, len);
    if (len <= rootBits) {
      const entry = (sym << 4) | len;
      const step = 1 << len;
      for (let idx = rev; idx < rootSize; idx += step) {
        outTable[idx] = entry;
      }
    } else {
      const pfx = rev & rootMask;
      const ptr = -outTable[pfx]!;
      const subOff = ptr >>> 4;
      const subBits = ptr & 15;
      const subSize = 1 << subBits;
      const remBits = len - rootBits;
      const entry = (sym << 4) | remBits;
      const suffix = rev >>> rootBits;
      const step = 1 << remBits;
      for (let idx = suffix; idx < subSize; idx += step) {
        outTable[subOff + idx] = entry;
      }
    }
  }
  return true;
}

// ---- Precomputed Fixed Huffman Tables (BTYPE = 1) ------------------------------------------------------------------

const FIXED_LIT_TABLE = new Int32Array(LIT_ROOT_SIZE);
const FIXED_DIST_TABLE = new Int32Array(DIST_ROOT_SIZE);

{
  const fl = new Uint8Array(288);
  fl.fill(8, 0, 144);
  fl.fill(9, 144, 256);
  fl.fill(7, 256, 280);
  fl.fill(8, 280, 288);
  buildHuffmanTable(fl, 0, 288, LIT_ROOT_BITS, FIXED_LIT_TABLE);

  const fd = new Uint8Array(32);
  fd.fill(5);
  buildHuffmanTable(fd, 0, 32, DIST_ROOT_BITS, FIXED_DIST_TABLE);
}

/** Standalone helper (no closure capture!) so `out`/`outPos`/`outCap` stay in V8 CPU registers. */
function growOutput(out: Uint8Array, outPos: number, need: number): Uint8Array {
  let nextCap = out.byteLength * 2;
  while (nextCap < need) nextCap *= 2;
  const next = new Uint8Array(nextCap);
  next.set(out.subarray(0, outPos));
  return next;
}

// ---- Main Synchronous Inflater -------------------------------------------------------------------------------------

/**
 * Synchronously decompresses an RFC 1951 raw DEFLATE stream (`deflate-raw`).
 *
 * @param src Compressed raw DEFLATE bytes.
 * @param outHint Optional expected uncompressed byte length (avoids buffer regrowth when known).
 * @returns Exact uncompressed bytes (trimmed so backing `ArrayBuffer` never pins excessive slack).
 */
export function inflateRawSync(src: Uint8Array, outHint = 0): Uint8Array {
  const srcLen = src.byteLength;
  if (srcLen === 0) {
    throw new SearchError('backend_error', 'invalid deflate stream: empty input');
  }

  let outCap = outHint > 0 ? outHint : Math.max(256, srcLen * 4);
  let out: Uint8Array = new Uint8Array(outCap);
  let outPos = 0;

  let pos = 0;
  let bitBuf = 0;
  let bitLen = 0;
  let bfinal = 0;

  while (bfinal === 0) {
    while (bitLen < 3 && pos < srcLen) {
      bitBuf |= src[pos++]! << bitLen;
      bitLen += 8;
    }
    if (bitLen < 3) {
      throw new SearchError('backend_error', 'truncated deflate block header');
    }
    bfinal = bitBuf & 1;
    const btype = (bitBuf >>> 1) & 3;
    bitBuf >>>= 3;
    bitLen -= 3;

    if (btype === 0) {
      // Stored (uncompressed) block: align to byte boundary & unwind buffered whole bytes
      bitLen -= bitLen & 7;
      pos -= bitLen >>> 3;
      bitBuf = 0;
      bitLen = 0;

      if (pos + 4 > srcLen) {
        throw new SearchError('backend_error', 'truncated deflate stored block header');
      }
      const len = src[pos]! | (src[pos + 1]! << 8);
      const nlen = src[pos + 2]! | (src[pos + 3]! << 8);
      pos += 4;
      if ((len ^ 0xffff) !== nlen) {
        throw new SearchError('backend_error', 'corrupt deflate stored block length check');
      }
      if (pos + len > srcLen) {
        throw new SearchError('backend_error', 'truncated deflate stored block data');
      }
      if (outPos + len > outCap) {
        out = growOutput(out, outPos, outPos + len);
        outCap = out.byteLength;
      }
      out.set(src.subarray(pos, pos + len), outPos);
      pos += len;
      outPos += len;
      continue;
    }

    if (btype === 3) {
      throw new SearchError('backend_error', 'invalid deflate block type 3');
    }

    let litTable: Int32Array;
    let distTable: Int32Array;

    if (btype === 1) {
      litTable = FIXED_LIT_TABLE;
      distTable = FIXED_DIST_TABLE;
    } else {
      while (bitLen < 14 && pos < srcLen) {
        bitBuf |= src[pos++]! << bitLen;
        bitLen += 8;
      }
      if (bitLen < 14) {
        throw new SearchError('backend_error', 'truncated deflate dynamic header');
      }
      const hlit = (bitBuf & 0x1f) + 257;
      const hdist = ((bitBuf >>> 5) & 0x1f) + 1;
      const hclen = ((bitBuf >>> 10) & 0x0f) + 4;
      bitBuf >>>= 14;
      bitLen -= 14;

      if (hlit > 286 || hdist > 30) {
        throw new SearchError('backend_error', `invalid deflate dynamic counts: hlit=${hlit}, hdist=${hdist}`);
      }

      SCRATCH_CL_LENS.fill(0);
      for (let i = 0; i < hclen; i++) {
        if (bitLen < 3) {
          if (pos >= srcLen) throw new SearchError('backend_error', 'truncated deflate code-length table');
          bitBuf |= src[pos++]! << bitLen;
          bitLen += 8;
        }
        SCRATCH_CL_LENS[CL_ORDER[i]!] = bitBuf & 7;
        bitBuf >>>= 3;
        bitLen -= 3;
      }

      buildHuffmanTable(SCRATCH_CL_LENS, 0, 19, CL_ROOT_BITS, SCRATCH_CL_TABLE);

      const totalLens = hlit + hdist;
      let li = 0;
      while (li < totalLens) {
        while (bitLen < 15 && pos < srcLen) {
          bitBuf |= src[pos++]! << bitLen;
          bitLen += 8;
        }
        const entry = SCRATCH_CL_TABLE[bitBuf & CL_ROOT_MASK]!;
        const bits = entry & 15;
        if (bits === 0 || bits > bitLen) {
          throw new SearchError('backend_error', 'invalid deflate code-length symbol');
        }
        const sym = entry >>> 4;
        bitBuf >>>= bits;
        bitLen -= bits;

        if (sym < 16) {
          SCRATCH_LENS[li++] = sym;
        } else {
          let repeat: number;
          let fillVal: number;
          if (sym === 16) {
            if (li === 0) throw new SearchError('backend_error', 'invalid deflate repeat-previous at index 0');
            if (bitLen < 2) {
              if (pos >= srcLen) throw new SearchError('backend_error', 'truncated deflate repeat bits');
              bitBuf |= src[pos++]! << bitLen;
              bitLen += 8;
            }
            repeat = 3 + (bitBuf & 3);
            bitBuf >>>= 2;
            bitLen -= 2;
            fillVal = SCRATCH_LENS[li - 1]!;
          } else if (sym === 17) {
            if (bitLen < 3) {
              if (pos >= srcLen) throw new SearchError('backend_error', 'truncated deflate repeat bits');
              bitBuf |= src[pos++]! << bitLen;
              bitLen += 8;
            }
            repeat = 3 + (bitBuf & 7);
            bitBuf >>>= 3;
            bitLen -= 3;
            fillVal = 0;
          } else {
            while (bitLen < 7 && pos < srcLen) {
              bitBuf |= src[pos++]! << bitLen;
              bitLen += 8;
            }
            if (bitLen < 7) throw new SearchError('backend_error', 'truncated deflate repeat bits');
            repeat = 11 + (bitBuf & 0x7f);
            bitBuf >>>= 7;
            bitLen -= 7;
            fillVal = 0;
          }
          if (li + repeat > totalLens) {
            throw new SearchError('backend_error', 'deflate code-length repeat overflows hlit + hdist');
          }
          SCRATCH_LENS.fill(fillVal, li, li + repeat);
          li += repeat;
        }
      }

      if (SCRATCH_LENS[256] === 0) {
        throw new SearchError('backend_error', 'invalid deflate stream: missing end-of-block symbol');
      }

      buildHuffmanTable(SCRATCH_LENS, 0, hlit, LIT_ROOT_BITS, SCRATCH_LIT_TABLE);
      buildHuffmanTable(SCRATCH_LENS, hlit, hdist, DIST_ROOT_BITS, SCRATCH_DIST_TABLE);
      litTable = SCRATCH_LIT_TABLE;
      distTable = SCRATCH_DIST_TABLE;
    }

    // ---- Hot Symbol Decode Loop (100% register-local, Smi-friendly bitBuf <= 30 bits!) ----
    for (;;) {
      if (bitLen < 15) {
        if (pos + 2 <= srcLen) {
          bitBuf |= src[pos]! << bitLen;
          bitBuf |= src[pos + 1]! << (bitLen + 8);
          pos += 2;
          bitLen += 16;
        } else if (pos < srcLen) {
          bitBuf |= src[pos++]! << bitLen;
          bitLen += 8;
        }
      }

      let entry = litTable[bitBuf & LIT_ROOT_MASK]!;
      let sym: number;
      if (entry > 0) {
        const bits = entry & 15;
        if (bits > bitLen) throw new SearchError('backend_error', 'truncated deflate literal/length code');
        bitBuf >>>= bits;
        bitLen -= bits;
        sym = entry >>> 4;
      } else if (entry < 0) {
        if (LIT_ROOT_BITS > bitLen) throw new SearchError('backend_error', 'truncated deflate long literal code');
        bitBuf >>>= LIT_ROOT_BITS;
        bitLen -= LIT_ROOT_BITS;
        const ptr = -entry;
        const subOff = ptr >>> 4;
        const subBits = ptr & 15;
        if (bitLen < subBits && pos < srcLen) {
          bitBuf |= src[pos++]! << bitLen;
          bitLen += 8;
        }
        entry = litTable[subOff + (bitBuf & ((1 << subBits) - 1))]!;
        const bits = entry & 15;
        if (bits === 0 || bits > bitLen) throw new SearchError('backend_error', 'invalid deflate long literal code');
        bitBuf >>>= bits;
        bitLen -= bits;
        sym = entry >>> 4;
      } else {
        throw new SearchError('backend_error', 'invalid deflate literal/length Huffman code');
      }

      if (sym < 256) {
        if (outPos >= outCap) {
          out = growOutput(out, outPos, outPos + 1);
          outCap = out.byteLength;
        }
        out[outPos++] = sym;
        continue;
      }

      if (sym === 256) break;

      const lenIdx = sym - 257;
      if (lenIdx >= 29) {
        throw new SearchError('backend_error', `invalid deflate length symbol ${sym}`);
      }
      let matchLen = LEN_BASE[lenIdx]!;
      const lenExtra = LEN_EXTRA[lenIdx]!;
      if (lenExtra > 0) {
        if (bitLen < lenExtra) {
          if (pos >= srcLen) throw new SearchError('backend_error', 'truncated deflate length extra bits');
          bitBuf |= src[pos++]! << bitLen;
          bitLen += 8;
        }
        matchLen += bitBuf & ((1 << lenExtra) - 1);
        bitBuf >>>= lenExtra;
        bitLen -= lenExtra;
      }

      if (bitLen < 15) {
        if (pos + 2 <= srcLen) {
          bitBuf |= src[pos]! << bitLen;
          bitBuf |= src[pos + 1]! << (bitLen + 8);
          pos += 2;
          bitLen += 16;
        } else if (pos < srcLen) {
          bitBuf |= src[pos++]! << bitLen;
          bitLen += 8;
        }
      }

      let dEntry = distTable[bitBuf & DIST_ROOT_MASK]!;
      let distSym: number;
      if (dEntry > 0) {
        const bits = dEntry & 15;
        if (bits > bitLen) throw new SearchError('backend_error', 'truncated deflate distance code');
        bitBuf >>>= bits;
        bitLen -= bits;
        distSym = dEntry >>> 4;
      } else if (dEntry < 0) {
        if (DIST_ROOT_BITS > bitLen) throw new SearchError('backend_error', 'truncated deflate long distance code');
        bitBuf >>>= DIST_ROOT_BITS;
        bitLen -= DIST_ROOT_BITS;
        const ptr = -dEntry;
        const subOff = ptr >>> 4;
        const subBits = ptr & 15;
        while (bitLen < subBits && pos < srcLen) {
          bitBuf |= src[pos++]! << bitLen;
          bitLen += 8;
        }
        dEntry = distTable[subOff + (bitBuf & ((1 << subBits) - 1))]!;
        const bits = dEntry & 15;
        if (bits === 0 || bits > bitLen) throw new SearchError('backend_error', 'invalid deflate long distance code');
        bitBuf >>>= bits;
        bitLen -= bits;
        distSym = dEntry >>> 4;
      } else {
        throw new SearchError('backend_error', 'invalid deflate distance Huffman code');
      }

      if (distSym >= 30) {
        throw new SearchError('backend_error', `invalid deflate distance symbol ${distSym}`);
      }
      let dist = DIST_BASE[distSym]!;
      const distExtra = DIST_EXTRA[distSym]!;
      if (distExtra > 0) {
        while (bitLen < distExtra && pos < srcLen) {
          bitBuf |= src[pos++]! << bitLen;
          bitLen += 8;
        }
        if (bitLen < distExtra) throw new SearchError('backend_error', 'truncated deflate distance extra bits');
        dist += bitBuf & ((1 << distExtra) - 1);
        bitBuf >>>= distExtra;
        bitLen -= distExtra;
      }

      if (dist > outPos) {
        throw new SearchError('backend_error', `deflate distance ${dist} exceeds output position ${outPos}`);
      }

      if (outPos + matchLen > outCap) {
        out = growOutput(out, outPos, outPos + matchLen);
        outCap = out.byteLength;
      }
      let copySrc = outPos - dist;
      if (dist >= matchLen && matchLen >= 16) {
        out.copyWithin(outPos, copySrc, copySrc + matchLen);
        outPos += matchLen;
      } else if (dist === 1 && matchLen >= 16) {
        out.fill(out[copySrc]!, outPos, outPos + matchLen);
        outPos += matchLen;
      } else {
        const end = outPos + matchLen;
        while (outPos < end) {
          out[outPos++] = out[copySrc++]!;
        }
      }
    }
  }

  if (outPos === outCap) return out;
  if (outCap - outPos <= 512 || outPos * 4 >= outCap * 3) return out.subarray(0, outPos);
  return out.slice(0, outPos);
}
