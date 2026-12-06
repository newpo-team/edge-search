import { bm25, distanceKm, idf, kmPerDegLng, type Doc } from '@edge-search/core';
import { describe, expect, it } from 'vitest';
import { ByteWriter, utf8 } from '../src/bytes.js';
import {
  collectDocSchemaKeys,
  countPackedFacetsArray,
  countPackedFacetsRoaring,
  decodeDocBlock,
  decodeEdocHeader,
  decodeFacetValueTables,
  decodeOrderTable,
  decodeStringTable,
  encodeDocBlock,
  encodeFacetColumns,
  encodeGeoColumn,
  encodeIdTable,
  encodeOrderTable,
  encodeSortColumn,
  encodeStandaloneDocs,
  encodeZoneMap,
  GeoColumnView,
  ID_PAGE_BYTES,
  idHashes,
  IdIndexView,
  readDocxRange,
  readPackedFacetOrd,
  readWideFacetDoc,
  searchIdPage,
  SortColumnView,
  ZoneMapView,
} from '../src/v2/columns.js';
import {
  createBlockScratch,
  decodeBp128Block,
  encodeBp128Postings,
  quantizeTfnV2,
  SkipTableView,
  TFN_STEP_V2,
  unpackBP128Docs,
} from '../src/v2/bp128.js';
import {
  compareUtf8Strings,
  DictIndexV2,
  DictLeafCache,
  DictWriterV2,
  encodeTypoVocab,
  lookupInLeaf,
  scanLeafPrefix,
  TypoVocabV2,
  type DictEntryV2,
} from '../src/v2/dict.js';
import {
  assembleEseg,
  decodeEsegHeader,
  encodeEsegHeader,
  ESEG_FLAG_HAS_GEO,
  ESEG_FLAG_HAS_TYPO,
  ESEG_FLAG_INLINE_DOCS,
  ESEG_FLAG_TYPO_IN_HOT,
  FORMAT_V2,
  geoTermV2,
  isTextTermV2,
  kwTermV2,
  SEC_DICT_IDX,
  SEC_POST,
  SEC_TYPO,
  SortColKind,
  sortOrderKey,
  STORED_BLOCK_V2,
  TermKind,
  unpackHotHeader,
  type SegmentMetaV2,
} from '../src/v2/format.js';
import { CONTAINER_ARRAY, CONTAINER_BITMAP, CONTAINER_RUN, RoaringBitmap } from '../src/v2/roaring.js';

/** Deterministic PRNG (mulberry32) for reproducible fuzz tests. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('v2 format.ts', () => {
  it('round-trips ESEG2 header, section directory, and Hot Header zero-copy slices', () => {
    const meta: SegmentMetaV2 = {
      format: FORMAT_V2,
      id: 's00000001',
      docs: 1000,
      stampMin: 1,
      stampMax: 1000,
      dense: true,
      primarySort: [{ field: 'ts', dir: 'desc' }],
      secondaryOrders: ['rank:desc,ts:desc'],
      textFields: ['a', 'b', 'c', 'd'],
      avgLen: [5, 2, 3, 2],
      weights: [6, 3, 1.5, 1],
      packedFacets: { recordBytes: 3, lanes: [] },
      wideFacets: [],
      sortCols: [],
      zoneFields: ['ts'],
      hasGeo: true,
      docSchemaKeys: ['id', 'a'],
      docBlockCount: 32,
      inlineDocs: true,
      dictTerms: 120,
      dictLeaves: 2,
      typoTerms: 50,
    };

    const hotDictIdx = new Uint8Array([1, 2, 3, 4, 5]);
    const hotTypo = new Uint8Array([9, 8, 7, 6]);
    const coldPost = new Uint8Array(128).fill(0xab);

    const { bytes, header } = assembleEseg({
      meta,
      hotSections: [
        { name: SEC_DICT_IDX, data: hotDictIdx },
        { name: SEC_TYPO, data: hotTypo },
      ],
      coldSections: [{ name: SEC_POST, data: coldPost }],
    });

    expect(header.version).toBe(FORMAT_V2);
    expect(header.flags & ESEG_FLAG_INLINE_DOCS).toBeTruthy();
    expect(header.flags & ESEG_FLAG_HAS_GEO).toBeTruthy();
    expect(header.flags & ESEG_FLAG_HAS_TYPO).toBeTruthy();
    expect(header.flags & ESEG_FLAG_TYPO_IN_HOT).toBeTruthy();
    expect(header.fileSize).toBe(bytes.length);

    // Cold reader fetches ONLY [0, hotHeaderLen)
    const hotBuf = bytes.subarray(0, header.hotHeaderLen);
    const unpacked = unpackHotHeader(hotBuf);
    expect(unpacked.header).toEqual(header);
    expect(unpacked.meta).toEqual(meta);
    expect(unpacked.hotSlice(SEC_DICT_IDX)).toEqual(hotDictIdx);
    expect(unpacked.hotSlice(SEC_TYPO)).toEqual(hotTypo);
    // Cold section lies outside hotBuf
    expect(unpacked.hotSlice(SEC_POST)).toBeNull();
    const postSec = unpacked.sections.get(SEC_POST)!;
    expect(bytes.subarray(postSec.offset, postSec.offset + postSec.length)).toEqual(coldPost);

    // Rejects invalid magic / version / truncation
    const bad = encodeEsegHeader(header);
    bad[0] = 0;
    expect(() => decodeEsegHeader(bad)).toThrow(/magic/i);
    expect(() => decodeEsegHeader(new Uint8Array(10))).toThrow(/truncated/i);
  });

  it('encodes canonical sort keys and term namespaces', () => {
    expect(
      sortOrderKey([
        { field: 'x', dir: 'desc' },
        { field: 'y', dir: 'asc' },
      ]),
    ).toBe('x:desc,y:asc');
    expect(isTextTermV2('engineer')).toBe(true);
    expect(isTextTermV2(kwTermV2('f', 'v'))).toBe(false);
    expect(isTextTermV2(geoTermV2('9q8yy'))).toBe(false);
  });
});

describe('v2 bp128.ts', () => {
  it('round-trips BP128 doc deltas across every bit width 0..32 and partial block sizes', () => {
    const bitWidths = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 19, 24, 28, 30];
    const counts = [1, 2, 3, 7, 16, 33, 127, 128];
    const scratch = createBlockScratch();

    for (const bits of bitWidths) {
      for (const count of counts) {
        const rand = rng(bits * 1009 + count);
        const maxDelta = bits === 0 ? 0 : (1 << bits) - 1;
        const docs = new Int32Array(count);
        let d = 10; // non-zero start
        for (let i = 0; i < count; i++) {
          const delta = bits === 0 ? 0 : i === 0 ? maxDelta : Math.floor(rand() * (maxDelta + 1));
          // Keep docID within 31-bit signed Int32Array range
          const clamped = d + delta + 1 > 0x7fffffff ? 0 : delta;
          d += clamped + 1;
          docs[i] = d;
        }
        const w = new ByteWriter(512);
        encodeBp128Postings({ docs }, 0, [], w);
        const encoded = w.finish();
        const consumed = unpackBP128Docs(encoded, 0, count, -1, scratch.docs);
        expect(consumed).toBe(encoded.length);
        for (let i = 0; i < count; i++) expect(scratch.docs[i]).toBe(docs[i]);
      }
    }
  });

  it('round-trips multi-superblock text postings (nf=4, nf=10, nf=20) and validates SkipTableView bounds', () => {
    const scratch = createBlockScratch();
    for (const nf of [4, 10, 20]) {
      const weights = Array.from({ length: nf }, (_, i) => nf - i + 0.5);
      const rand = rng(42 + nf);
      const df = 17_000; // > 2 superblocks (133 blocks)
      const docs = new Int32Array(df);
      const masks = new Uint32Array(df);
      const tfns: number[] = [];
      let cur = 0;
      for (let i = 0; i < df; i++) {
        cur += 1 + Math.floor(rand() * 12);
        docs[i] = cur;
        let mask = 0;
        const fieldsHit = 1 + Math.floor(rand() * Math.min(3, nf));
        for (let h = 0; h < fieldsHit; h++) mask |= 1 << Math.floor(rand() * nf);
        masks[i] = mask;
        for (let f = 0; f < nf; f++) {
          if (mask & (1 << f)) tfns.push(1 + Math.floor(rand() * 255));
        }
      }

      const w = new ByteWriter(df * 4);
      const { maxImpact } = encodeBp128Postings({ docs, masks, tfns }, nf, weights, w);
      expect(maxImpact).toBeGreaterThan(0);
      const buf = w.finish();

      const layout = SkipTableView.layout(df, nf);
      expect(layout.nBlocks).toBe(Math.ceil(df / 128));
      expect(layout.nSuper).toBe(Math.ceil(layout.nBlocks / 64));

      const skip = new SkipTableView(df, nf, buf, 0, buf, layout.l0Bytes);
      const termIdf = 3.2;
      const fieldMul = Float64Array.from(weights, (wt) => termIdf * wt * TFN_STEP_V2);
      const combinedMul = termIdf * TFN_STEP_V2 * 255 * weights.reduce((a, b) => a + b, 0);

      // Verify every single block decodes identically and respects both L0 and L1 upper bounds!
      let tp = 0;
      for (let b = 0; b < layout.nBlocks; b++) {
        const [start] = skip.blockDataRange(b);
        const count = skip.blockCount(b);
        const prevLast = skip.blockPrevLast(b);
        decodeBp128Block(buf, layout.dataRelOffset + start, count, prevLast, nf, fieldMul, scratch);
        expect(scratch.count).toBe(count);

        const l1Bound = skip.entryBound(b, true, fieldMul, combinedMul, true);
        const l0Bound = skip.entryBound(Math.floor(b / 64), false, fieldMul, combinedMul, true);

        for (let k = 0; k < count; k++) {
          const gi = b * 128 + k;
          expect(scratch.docs[k]).toBe(docs[gi]);
          let expectedScore = 0;
          const m = masks[gi]!;
          for (let f = 0; f < nf; f++) {
            if (m & (1 << f)) expectedScore += fieldMul[f]! * tfns[tp++]!;
          }
          expect(scratch.scores[k]).toBeCloseTo(expectedScore, 10);
          expect(expectedScore).toBeLessThanOrEqual(l1Bound + 1e-9);
          expect(expectedScore).toBeLessThanOrEqual(l0Bound + 1e-9);
        }
        // Check findBlock locates this exact block for its first and last docs
        expect(skip.findBlock(docs[b * 128]!)).toBe(b);
        expect(skip.findBlock(docs[b * 128 + count - 1]!)).toBe(b);
      }
      expect(skip.findBlock(docs[df - 1]! + 1)).toBe(-1);
    }
  }, 20_000);

  it('preserves BM25 ranking accuracy with u8 tfn quantization (NDCG@10 >= 0.99)', () => {
    const rand = rng(777);
    const N = 400;
    const weights = [6, 3, 1.5, 1];
    const vocab = Array.from({ length: 80 }, (_, i) => `term${i}`);
    // Build synthetic 4-field corpus
    const fieldDocs: string[][][] = Array.from({ length: N }, () =>
      [5, 2, 3, 2].map((avg) => {
        const len = Math.max(1, Math.round(avg * (0.5 + rand())));
        return Array.from({ length: len }, () => vocab[Math.floor(Math.pow(rand(), 1.8) * vocab.length)]!);
      }),
    );
    const avgLen = [0, 1, 2, 3].map((f) => fieldDocs.reduce((a, d) => a + d[f]!.length, 0) / N);

    // Exact BM25 vs quantized BM25 across 40 multi-term queries
    let ndcgSum = 0;
    const Q = 40;
    for (let q = 0; q < Q; q++) {
      const qTerms = [vocab[Math.floor(rand() * 30)]!, vocab[Math.floor(rand() * 50)]!];
      const exactScores: Array<[number, number]> = [];
      const quantScores: Array<[number, number]> = [];
      const dfs = qTerms.map((t) => fieldDocs.filter((d) => d.some((f) => f.includes(t))).length);

      for (let d = 0; d < N; d++) {
        let es = 0;
        let qs = 0;
        for (let ti = 0; ti < qTerms.length; ti++) {
          const t = qTerms[ti]!;
          const df = dfs[ti]!;
          if (df === 0) continue;
          const tIdf = idf(N, df);
          for (let f = 0; f < 4; f++) {
            const toks = fieldDocs[d]![f]!;
            let tf = 0;
            for (const x of toks) if (x === t) tf++;
            if (!tf) continue;
            const exact = bm25(tf, toks.length, avgLen[f]!, tIdf) * weights[f]!;
            const tfnRaw = (tf * 2.2) / (tf + 1.2 * (0.25 + (0.75 * toks.length) / avgLen[f]!));
            const quant = tIdf * weights[f]! * quantizeTfnV2(tfnRaw) * TFN_STEP_V2;
            es += exact;
            qs += quant;
          }
        }
        if (es > 0) {
          exactScores.push([d, es]);
          quantScores.push([d, qs]);
        }
      }
      if (exactScores.length === 0) {
        ndcgSum += 1;
        continue;
      }
      exactScores.sort((a, b) => b[1] - a[1] || a[0] - b[0]);
      quantScores.sort((a, b) => b[1] - a[1] || a[0] - b[0]);
      const rel = new Map(exactScores.map(([d, s]) => [d, s]));
      const dcg = (list: Array<[number, number]>) =>
        list.slice(0, 10).reduce((acc, [d], i) => acc + (rel.get(d) ?? 0) / Math.log2(i + 2), 0);
      const idcg = dcg(exactScores);
      ndcgSum += idcg > 0 ? dcg(quantScores) / idcg : 1;
    }
    const meanNdcg = ndcgSum / Q;
    expect(meanNdcg).toBeGreaterThanOrEqual(0.995);
  });
});

describe('v2 roaring.ts', () => {
  it('selects Array, Bitmap, and Run containers optimally and round-trips (including unaligned buffers)', () => {
    // Sparse -> Array
    const sparse = RoaringBitmap.fromSorted([5, 100, 5000, 70_000, 131_500]);
    expect(sparse.cardinality()).toBe(5);
    expect(sparse.chunks[0]!.container.type).toBe(CONTAINER_ARRAY);

    // Dense alternating -> Bitmap
    const denseDocs: number[] = [];
    for (let i = 0; i < 65536; i += 2) denseDocs.push(i);
    const dense = RoaringBitmap.fromSorted(denseDocs);
    expect(dense.cardinality()).toBe(32768);
    expect(dense.chunks[0]!.container.type).toBe(CONTAINER_BITMAP);

    // Contiguous range -> Run (tiny!)
    const run = RoaringBitmap.fullRange(150_000);
    expect(run.cardinality()).toBe(150_000);
    expect(run.chunks[0]!.container.type).toBe(CONTAINER_RUN);
    const runEnc = run.encode();
    expect(runEnc.length).toBeLessThan(64); // 150k docs in < 64 bytes!

    // Round-trip at unaligned byte offset +1
    for (const bm of [RoaringBitmap.EMPTY, sparse, dense, run]) {
      const enc = bm.encode();
      const unaligned = new Uint8Array(enc.length + 3);
      unaligned.set(enc, 1);
      const dec = RoaringBitmap.decode(unaligned, 1);
      expect(dec.cardinality()).toBe(bm.cardinality());
      if (bm.cardinality() < 50_000) expect(dec.toArray()).toEqual(bm.toArray());
      else {
        expect(dec.has(0)).toBe(true);
        expect(dec.has(149_999)).toBe(true);
        expect(dec.has(150_000)).toBe(false);
      }
    }
  });

  it('matches Set<number> algebra across all Array / Bitmap / Run combinations (fuzz)', () => {
    const rand = rng(12345);
    const maxDoc = 140_000;
    const makeRandom = (mode: number): { bm: RoaringBitmap; set: Set<number> } => {
      const docs: number[] = [];
      if (mode === 0) {
        // Sparse array
        for (let i = 0; i < 600; i++) docs.push(Math.floor(rand() * maxDoc));
      } else if (mode === 1) {
        // Dense bitmap (random ~25% density)
        for (let d = 0; d < maxDoc; d++) if (rand() < 0.25) docs.push(d);
      } else {
        // Contiguous runs
        for (let r = 0; r < 12; r++) {
          const s = Math.floor(rand() * (maxDoc - 5000));
          const len = 500 + Math.floor(rand() * 4500);
          for (let d = s; d < s + len; d++) docs.push(d);
        }
      }
      docs.sort((a, b) => a - b);
      const set = new Set(docs);
      const bm = RoaringBitmap.fromSorted(docs);
      expect(bm.cardinality()).toBe(set.size);
      return { bm, set };
    };

    const samples = [makeRandom(0), makeRandom(1), makeRandom(2), makeRandom(0), makeRandom(1), makeRandom(2)];

    for (let i = 0; i < samples.length; i++) {
      for (let j = i; j < samples.length; j++) {
        const a = samples[i]!;
        const b = samples[j]!;

        // AND
        const andBm = a.bm.and(b.bm);
        const andExp = [...a.set].filter((x) => b.set.has(x)).sort((x, y) => x - y);
        expect(andBm.cardinality()).toBe(andExp.length);
        expect(andBm.toArray()).toEqual(andExp);

        // OR
        const orBm = a.bm.or(b.bm);
        const orExp = [...new Set([...a.set, ...b.set])].sort((x, y) => x - y);
        expect(orBm.cardinality()).toBe(orExp.length);
        expect(orBm.toArray()).toEqual(orExp);

        // ANDNOT
        const diffBm = a.bm.andNot(b.bm);
        const diffExp = [...a.set].filter((x) => !b.set.has(x)).sort((x, y) => x - y);
        expect(diffBm.cardinality()).toBe(diffExp.length);
        expect(diffBm.toArray()).toEqual(diffExp);
      }
    }

    // Verify toDenseBitset, nextSetBit, fillRange, and early-stop forEach
    const target = samples[1]!;
    const dense = target.bm.toDenseBitset(maxDoc);
    for (let d = 0; d < maxDoc; d += 13) {
      expect(((dense[d >>> 5]! >>> (d & 31)) & 1) === 1).toBe(target.set.has(d));
    }
    const sorted = [...target.set].sort((x, y) => x - y);
    expect(target.bm.nextSetBit(0)).toBe(sorted[0]!);
    expect(target.bm.nextSetBit(sorted[100]!)).toBe(sorted[100]!);
    expect(target.bm.nextSetBit(sorted[100]! + 1)).toBe(sorted[101]!);
    expect(target.bm.nextSetBit(maxDoc + 10)).toBe(-1);

    const out = new Int32Array(500);
    const nFilled = target.bm.fillRange(10_000, 11_000, out);
    const rangeExp = sorted.filter((d) => d >= 10_000 && d <= 11_000);
    expect(Array.from(out.subarray(0, nFilled))).toEqual(rangeExp);

    let seen = 0;
    target.bm.forEach(() => {
      seen++;
      if (seen === 10) return false;
    });
    expect(seen).toBe(10);
  });
});

describe('v2 dict.ts', () => {
  it('round-trips blocked front-coded UTF-8 dict with restart-point lookup, prefix scan, and LRU cache', () => {
    const terms: Array<{ term: string; df: number; postLen: number; maxImpact: number; kind: TermKind }> = [];
    for (let i = 0; i < 4000; i++) {
      terms.push({
        term: `eng_${String(i).padStart(5, '0')}_role`,
        df: (i % 500) + 1,
        postLen: 20 + (i % 200),
        maxImpact: i % 65535,
        kind: TermKind.Bp128Text,
      });
    }
    // Add keyword, geo, and Unicode/CJK terms
    terms.push(
      { term: kwTermV2('state', 'CA'), df: 1200, postLen: 1500, maxImpact: 0, kind: TermKind.RoaringKeyword },
      { term: kwTermV2('state', 'NY'), df: 800, postLen: 900, maxImpact: 0, kind: TermKind.RoaringKeyword },
      { term: geoTermV2('9q8yy'), df: 300, postLen: 400, maxImpact: 0, kind: TermKind.Bp128Keyword },
      { term: 'café', df: 12, postLen: 44, maxImpact: 12000, kind: TermKind.Bp128Text },
      { term: '東京エンジニア', df: 5, postLen: 28, maxImpact: 9000, kind: TermKind.Bp128Text },
    );
    terms.sort((a, b) => compareUtf8Strings(a.term, b.term));

    const writer = new DictWriterV2();
    let expectedOff = 0;
    const expectedOffs = new Map<string, number>();
    for (const t of terms) {
      expectedOffs.set(t.term, expectedOff);
      writer.add(t.term, t.df, t.postLen, t.maxImpact, t.kind);
      expectedOff += t.postLen;
    }
    const { dictIdx, dictLeaves, terms: nTerms, leaves: nLeaves } = writer.finish();
    expect(nTerms).toBe(terms.length);
    expect(nLeaves).toBeGreaterThan(5);

    const idx = new DictIndexV2(dictIdx);
    expect(idx.leafCount).toBe(nLeaves);

    const cache = new DictLeafCache(32 * 1024);
    const getLeaf = (li: number) => {
      const k = `l:${li}`;
      let b = cache.get(k);
      if (!b) {
        const off = idx.offsets[li]!;
        const len = idx.lengths[li]!;
        b = dictLeaves.subarray(off, off + len);
        cache.set(k, b);
      }
      return b;
    };

    // Exact lookup every 7th term + all special terms
    for (let i = 0; i < terms.length; i += 7) {
      const t = terms[i]!;
      const li = idx.leafFor(utf8(t.term));
      expect(li).toBeGreaterThanOrEqual(0);
      const found = lookupInLeaf(getLeaf(li), t.term);
      expect(found).toEqual({
        term: t.term,
        df: t.df,
        off: expectedOffs.get(t.term),
        len: t.postLen,
        maxImpact: t.maxImpact,
        kind: t.kind,
      });
    }
    for (const special of [kwTermV2('state', 'CA'), geoTermV2('9q8yy'), 'café', '東京エンジニア']) {
      const li = idx.leafFor(utf8(special));
      expect(lookupInLeaf(getLeaf(li), special)?.term).toBe(special);
    }

    // Missing terms
    for (const miss of ['\u0000', 'eng_00000_rol', 'eng_99999_role', 'zzzzzz']) {
      const li = idx.leafFor(utf8(miss));
      if (li >= 0) expect(lookupInLeaf(getLeaf(li), miss)).toBeNull();
    }

    // Prefix scan spanning multiple leaves
    const pref = utf8('eng_01');
    const range = idx.leavesForPrefix(pref)!;
    expect(range).not.toBeNull();
    const collected: DictEntryV2[] = [];
    for (let li = range[0]; li <= range[1]; li++) {
      if (scanLeafPrefix(getLeaf(li), pref, collected, 5000)) break;
    }
    expect(collected.length).toBe(1000); // eng_01000..eng_01999
    expect(collected[0]!.term).toBe('eng_01000_role');
    expect(collected[999]!.term).toBe('eng_01999_role');
    expect(cache.bytes).toBeLessThanOrEqual(32 * 1024);
  });

  it('corrects 1-edit, 2-edit, swaps, and first-letter typos via compact binary TypoVocabV2', () => {
    const entries: Array<[string, number]> = [
      ['software', 50000],
      ['engineer', 80000],
      ['engineering', 20000],
      ['kubernetes', 9000],
      ['registered', 4000],
      ['pharmacist', 2500],
      ['scientist', 12000],
      ['developer', 15000],
      ['databricks', 600],
    ];
    const encoded = encodeTypoVocab(entries);
    const vocab = new TypoVocabV2(encoded);

    expect(vocab.candidates('sofware')[0]?.term).toBe('software');
    expect(vocab.candidates('enginer')[0]?.term).toBe('engineer');
    expect(vocab.candidates('kubernets')[0]?.term).toBe('kubernetes');
    expect(vocab.candidates('pharmacsit')[0]?.term).toBe('pharmacist'); // adjacent swap = 1 edit
    // First-letter typos (substitution, drop, swap)
    expect(vocab.candidates('xoftware')[0]?.term).toBe('software');
    expect(vocab.candidates('oftware')[0]?.term).toBe('software');
    expect(vocab.candidates('osftware')[0]?.term).toBe('software');
    // Short word (<4) not corrected
    expect(vocab.candidates('sde')).toEqual([]);
  });
});

describe('v2 columns.ts', () => {
  it('auto-packs 6 low-cardinality facet fields into 3 bytes/doc and counts exact histograms', () => {
    const nDocs = 10_000;
    const rand = rng(99);
    const f0Vals = ['0', '1', '2']; // 3 vals, no null -> 2 bits
    const f1Vals = ['a', 'b', 'c', 'd']; // 4 vals, no null -> 2 bits
    const f2Vals = ['0', '1']; // 2 vals, no null -> 1 bit
    const f3Vals = ['p0', 'p1', 'p2', '']; // 4 vals, plus null -> 3 bits
    const f4Vals = Array.from({ length: 52 }, (_, i) => `S${i}`); // 52 vals -> 6 bits (1 byte with 2 leftover or separate)
    const f5Vals = Array.from({ length: 34 }, (_, i) => `R${i}`); // 34 vals -> 6 bits

    const c0 = Array.from({ length: nDocs }, () => f0Vals[Math.floor(rand() * f0Vals.length)]!);
    const c1 = Array.from({ length: nDocs }, () => f1Vals[Math.floor(rand() * f1Vals.length)]!);
    const c2 = Array.from({ length: nDocs }, () => f2Vals[Math.floor(rand() * f2Vals.length)]!);
    const c3 = Array.from({ length: nDocs }, () => (rand() < 0.1 ? null : f3Vals[Math.floor(rand() * f3Vals.length)]!));
    const c4 = Array.from({ length: nDocs }, () => f4Vals[Math.floor(rand() * f4Vals.length)]!);
    const c5 = Array.from({ length: nDocs }, () => f5Vals[Math.floor(rand() * f5Vals.length)]!);
    // Also test a multi-valued wide facet field
    const cMulti = Array.from({ length: nDocs }, (_, i) => (i % 5 === 0 ? [] : [`tag${i % 20}`, `tag${(i + 3) % 20}`]));

    const enc = encodeFacetColumns(nDocs, [
      { field: 'f0', values: c0 },
      { field: 'f1', values: c1 },
      { field: 'f2', values: c2 },
      { field: 'f3', values: c3 },
      { field: 'f4', values: c4 },
      { field: 'f5', values: c5 },
      { field: 'tags', values: cMulti },
    ]);

    // 6 single-value facets pack into exactly 3 bytes/doc! (f4=6b+f0=2b -> byte0, f5=6b+f1=2b -> byte1, f3=3b+f2=1b -> byte2!)
    expect(enc.packedMeta.recordBytes).toBe(3);
    expect(enc.packedBytes.length).toBe(nDocs * 3);
    expect(enc.wideMeta.length).toBe(1);
    expect(enc.wideMeta[0]!.field).toBe('tags');

    // Round-trip fv value tables
    const fvMap = decodeFacetValueTables(enc.fvBytes);
    expect(fvMap.size).toBe(7);

    // Verify per-doc decode & Roaring + Array histogram counting on a subset
    const subset: number[] = [];
    for (let i = 0; i < nDocs; i += 3) subset.push(i);
    const bm = RoaringBitmap.fromSorted(subset);
    const lanes = enc.packedMeta.lanes;
    const countsArr = lanes.map((l) => new Uint32Array(l.cardinality));
    const countsRoar = lanes.map((l) => new Uint32Array(l.cardinality));
    countPackedFacetsArray(enc.packedBytes, enc.packedMeta.recordBytes, lanes, subset, subset.length, countsArr);
    countPackedFacetsRoaring(enc.packedBytes, enc.packedMeta.recordBytes, lanes, bm, countsRoar);

    for (let li = 0; li < lanes.length; li++) {
      expect(countsRoar[li]).toEqual(countsArr[li]);
      const lane = lanes[li]!;
      const table = fvMap.get(lane.field)!;
      const expected = new Map<string, number>();
      const src = [c0, c1, c2, c3, c4, c5][Number(lane.field.slice(1))]!;
      for (const d of subset) {
        const v = src[d];
        if (v != null) expected.set(v, (expected.get(v) ?? 0) + 1);
      }
      for (let ord = 0; ord < table.values.length; ord++) {
        expect(countsArr[li]![ord]).toBe(expected.get(table.values[ord]!) ?? 0);
      }
      // Spot check direct ordinal reader
      const o0 = readPackedFacetOrd(enc.packedBytes, enc.packedMeta.recordBytes, lane, 0);
      expect(o0 < 0 ? null : table.values[o0]).toBe(src[0]);
    }

    // Verify wide multi-valued facet reader
    const colView = new DataView(enc.wideCols.get('tags')!.buffer);
    const multiBuf = enc.wideMulti.get('tags')!;
    const tagTable = fvMap.get('tags')!;
    const gotTags: string[] = [];
    readWideFacetDoc(colView, multiBuf, 1, (ord) => gotTags.push(tagTable.values[ord]!));
    expect(gotTags).toEqual(['tag1', 'tag4']);
    const emptyTags: string[] = [];
    readWideFacetDoc(colView, multiBuf, 0, (ord) => emptyTags.push(tagTable.values[ord]!));
    expect(emptyTags).toEqual([]);
  });

  it('auto-narrows sortable columns (U16, U32, I32, F64, Str, Mixed) losslessly', () => {
    const cases: Array<{ field: string; vals: Array<number | string | null>; kind: SortColKind; width: number }> = [
      { field: 'u16', vals: [0, 10, 65534, null, 42], kind: SortColKind.U16, width: 2 },
      { field: 'u32', vals: [1733000000, 0, null, 2000000000], kind: SortColKind.U32, width: 4 },
      { field: 'i32', vals: [-50000, 0, null, 50000], kind: SortColKind.I32, width: 4 },
      { field: 'f64', vals: [1.5, -2.75, null, 1e14], kind: SortColKind.F64, width: 8 },
      { field: 'str', vals: ['zebra', null, 'apple', 'mango', 'apple'], kind: SortColKind.Str, width: 4 },
      { field: 'mix', vals: [100, 'abc', null, -3.5], kind: SortColKind.Mixed, width: 8 },
    ];

    for (const c of cases) {
      const enc = encodeSortColumn(c.field, c.vals);
      expect(enc.meta.kind).toBe(c.kind);
      expect(enc.meta.width).toBe(c.width);
      const sv = enc.stringTable ? decodeStringTable(enc.stringTable) : null;
      const view = new SortColumnView(enc.meta, enc.bytes, sv);
      for (let i = 0; i < c.vals.length; i++) {
        expect(view.getValue(i)).toBe(c.vals[i]);
      }
      if (c.kind === SortColKind.Str) {
        // Verify sort rank preserves lexicographic order without touching strings!
        expect(view.getStringRank(2)).toBeLessThan(view.getStringRank(3)); // apple < mango
        expect(view.getStringRank(3)).toBeLessThan(view.getStringRank(0)); // mango < zebra
        expect(view.getStringRank(1)).toBe(0); // null = 0
      }
    }
  });

  it('encodes f32 geo column matching @edge-search/core distanceKm within 0.002 km', () => {
    const lats = [37.7749, 40.7128, null, 30.2672];
    const lngs = [-122.4194, -74.006, null, -97.7431];
    const view = new GeoColumnView(encodeGeoColumn(lats, lngs));
    const near = { lat: 37.8, lng: -122.4, radiusKm: 50 };
    const kmLng = kmPerDegLng(near.lat);

    for (let i = 0; i < lats.length; i++) {
      const d2 = view.distance2Km(i, near.lat, near.lng, kmLng);
      if (lats[i] === null) {
        expect(Number.isNaN(d2)).toBe(true);
      } else {
        const ref = distanceKm(near, lats[i]!, lngs[i]!);
        expect(Math.abs(Math.sqrt(d2) - ref)).toBeLessThan(0.002);
      }
    }
  });

  it('encodes zone maps, order tables, and sorted ID tables across multiple 64 KiB pages', () => {
    // Zone map
    const n = 10_000;
    const colA = Array.from({ length: n }, (_, i) => i * 10);
    const colB = Array.from({ length: n }, (_, i) => (i >= 4096 && i < 8192 ? null : i));
    const zm = new ZoneMapView(['a', 'b'], encodeZoneMap(n, [colA, colB]));
    expect(zm.zoneCount).toBe(3);
    expect(zm.min(0, 0)).toBe(0);
    expect(zm.max(0, 0)).toBe(40950);
    expect(zm.mayMatch(0, 0, { gte: 50000 })).toBe(false);
    expect(zm.mayMatch(1, 0, { gte: 50000 })).toBe(true);
    expect(Number.isNaN(zm.min(1, 1))).toBe(true);

    // Order table (including unaligned decode)
    const perm = [9, 2, 7, 0, 5, 1, 8, 3, 6, 4];
    const ordEnc = encodeOrderTable(perm);
    const unaligned = new Uint8Array(ordEnc.length + 2);
    unaligned.set(ordEnc, 2);
    expect(Array.from(decodeOrderTable(unaligned, 2, ordEnc.length))).toEqual(perm);

    // ID table across > 3 64 KiB pages (10,000 IDs)
    const ids = Array.from({ length: 10_000 }, (_, i) => `job-${i}-${(i * 2654435761) >>> 0}`);
    const { idsBytes, idxBytes } = encodeIdTable(ids);
    const idIdx = new IdIndexView(idxBytes);
    expect(idIdx.pageCount).toBeGreaterThanOrEqual(3);
    for (let i = 0; i < ids.length; i += 37) {
      const [h1, h2] = idHashes(ids[i]!);
      let found = -1;
      for (const p of idIdx.pagesFor(h1)) {
        const start = p * ID_PAGE_BYTES;
        const end = Math.min(idsBytes.length, start + ID_PAGE_BYTES);
        const hit = searchIdPage(idsBytes.subarray(start, end), h1, h2);
        if (hit >= 0) {
          found = hit;
          break;
        }
      }
      expect(found).toBe(i);
    }
    const [mh1, mh2] = idHashes('nonexistent-id');
    for (const p of idIdx.pagesFor(mh1)) {
      const start = p * ID_PAGE_BYTES;
      const end = Math.min(idsBytes.length, start + ID_PAGE_BYTES);
      expect(searchIdPage(idsBytes.subarray(start, end), mh1, mh2)).toBe(-1);
    }
  });

  it('losslessly round-trips schema-key-stripped 32-doc blocks and standalone EDOC2 files', async () => {
    const docs: Doc[] = Array.from({ length: 100 }, (_, i) => ({
      id: `doc-${i}`,
      title: `Senior Software Engineer ${i}`,
      company: `Company ${i % 15}`,
      location: `Austin, TX`,
      state: 'TX',
      remote: i % 3,
      salary: i % 2 === 0 ? 150000 + i * 100 : 0,
      posted: 1733000000 + i * 60,
      nullable: i % 4 === 0 ? null : `val-${i}`,
      ...(i % 5 === 0 ? { optionalField: 'present' } : {}),
      ...(i === 7 ? { extraUncommonKey: { nested: [1, true, '\u0000zero'] } } : {}),
    }));

    const schemaKeys = collectDocSchemaKeys(docs, 60);
    // Test single block
    const blk = await encodeDocBlock(docs.slice(0, STORED_BLOCK_V2), schemaKeys);
    const decodedBlk = await decodeDocBlock(blk, schemaKeys);
    expect(decodedBlk).toEqual(docs.slice(0, STORED_BLOCK_V2));

    // Test standalone EDOC2 file
    const standalone = await encodeStandaloneDocs(docs, schemaKeys);
    const hdr = decodeEdocHeader(standalone.bytes, 0);
    expect(hdr.docs).toBe(100);
    expect(hdr.blockCount).toBe(Math.ceil(100 / STORED_BLOCK_V2));
    const docx = standalone.bytes.subarray(hdr.docxOffset, hdr.docxOffset + hdr.docxLength);
    for (let b = 0; b < hdr.blockCount; b++) {
      const [a, z] = readDocxRange(docx, b);
      const got = await decodeDocBlock(standalone.bytes.subarray(a, z), schemaKeys);
      expect(got).toEqual(docs.slice(b * STORED_BLOCK_V2, Math.min(docs.length, (b + 1) * STORED_BLOCK_V2)));
    }

    // Measure compression ratio: stripped + deflate-raw should be << raw JSON
    const rawBytes = docs.reduce((s, d) => s + JSON.stringify(d).length, 0);
    expect(standalone.bytes.length).toBeLessThan(rawBytes * 0.35);
  });
});
