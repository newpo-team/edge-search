/**
 * Builds one immutable segment from documents streamed in insertion order.
 *
 * Postings are accumulated per term in memory (SPIMI) and, when a {@link SpillStore} is given, spilled to sorted
 * runs once they exceed `spillBytes`; `finish()` merges the runs term by term, so the postings part of a build needs
 * memory for the buffer, not for the segment. Stored documents and rows stream to their objects as documents arrive.
 * What stays in memory grows with the segment: ≈ 22 bytes per document (id hashes, field lengths, block offsets) plus
 * the distinct facet / sortable string values — ~250 MB for a 10M-document segment.
 *
 * @module
 */
import {
  docId,
  geoCells,
  hash53,
  pointOf,
  sortValue,
  storedPart,
  textOf,
  valuesOf,
  BM25_B,
  BM25_K1,
  type Doc,
  type ResolvedSchema,
} from '@edge-search/core';
import { ByteReader, ByteWriter, utf8 } from './bytes.js';
import { deflateRaw, type Compressor } from './deflate.js';
import { DictWriter } from './dict.js';
import { geoTerm, isTextTerm, kwTerm, segKey, STORED_BLOCK, ZONE, type RowField, type SegmentMeta } from './format.js';
import { trieTerms } from './trie.js';
import { BITMAP, encodePostings, quantizeTfn, useBitmap } from './postings.js';
import type { ObjectWriter, SegmentStore } from './store.js';

/** Temporary storage for sorted postings runs (the Node CLI uses files). */
export interface SpillStore {
  create(): Promise<{ write(b: Uint8Array): Promise<void>; close(): Promise<SpillRun> }>;
}
export interface SpillRun {
  read(): AsyncIterable<Uint8Array>;
  remove(): Promise<void>;
}

export interface BuilderOptions {
  /** Stamp of the first document (documents get consecutive stamps unless `add` passes one). */
  stampBase: number;
  /** Spill postings to sorted runs beyond `spillBytes` (default: keep everything in memory). */
  spill?: SpillStore;
  /** Postings buffer before a spill (default 256 MiB). */
  spillBytes?: number;
  /** Compressor for stored blocks (default deflate-raw via CompressionStream; Node can pass zlib). */
  compress?: Compressor;
  /** Typo vocabulary: max terms kept per (first letter, length) group (default 2,048). */
  typoGroup?: number;
  /** Max documents in one segment (local doc numbers are u32; default 2^31). */
  maxDocs?: number;
}

/** Sort / zone value encodings in a row slot (8 bytes): numbers as f64, strings as a tagged NaN, null as NaN. */
const NULL_HI = 0x7ff80000;
const STR_HI = 0x7ff90000;

/** Facet slot: ordinal + 1, or this bit + offset into fm.<n> for multi-valued documents. */
export const MULTI = 0x80000000;

type Acc = { w: ByteWriter; last: number; df: number };

/** Buffers small writes into ~1 MiB chunks. */
class Sink {
  private buf = new ByteWriter(1 << 20);
  size = 0;
  constructor(readonly w: ObjectWriter) {}
  async write(b: Uint8Array): Promise<void> {
    this.buf.bytes(b);
    this.size += b.length;
    if (this.buf.length >= 1 << 20) await this.flush();
  }
  w_(): ByteWriter {
    return this.buf;
  }
  async after(n: number): Promise<void> {
    this.size += n;
    if (this.buf.length >= 1 << 20) await this.flush();
  }
  async flush(): Promise<void> {
    if (!this.buf.length) return;
    await this.w.write(this.buf.finish());
    this.buf.reset();
  }
  async close(): Promise<number> {
    await this.flush();
    return this.w.close();
  }
}

export class SegmentBuilder {
  private readonly nf: number;
  private readonly terms = new Map<string, Acc>();
  private accBytes = 0;
  private readonly runs: SpillRun[] = [];
  private n = 0;
  private readonly lens: number[][] = [];
  private lensBuf: Uint16Array;
  private readonly sumLen: number[];
  private readonly h1: number[] = [];
  private readonly h2: number[] = [];
  private readonly stamps: number[] = [];
  private dense = true;
  private readonly rowFields: RowField[] = [];
  private facetSlots: Uint32Array[];
  private cols = new Map<string, Sink>();
  private readonly facetFields: string[];
  private readonly facetVals: Array<Map<string, number>>;
  private readonly facetCounts: number[][];
  private readonly fmSinks: Array<Sink | null>;
  private readonly sortFields: string[];
  private readonly strVals: Array<Map<string, number>>;
  private readonly zoneFields: string[];
  private zoneMin: number[] = [];
  private zoneMax: number[] = [];
  private readonly zones: number[] = [];
  private pendingDocs: string[] = [];
  private readonly docOffsets: number[] = [0];
  private sinks!: { docs: Sink };
  private opened = false;
  private readonly compress: Compressor;

  constructor(
    readonly schema: ResolvedSchema,
    private readonly store: SegmentStore,
    private readonly prefix: string,
    readonly id: string,
    private readonly o: BuilderOptions,
  ) {
    this.nf = schema.textFields.length;
    this.sumLen = new Array<number>(this.nf).fill(0);
    this.lensBuf = new Uint16Array(1024 * this.nf);
    this.compress = o.compress ?? deflateRaw;
    this.rowFields.push({ name: '_stamp', kind: 'stamp', width: 4, obj: 'c.stamp' });
    this.sortFields = [...schema.sortable];
    this.sortFields.forEach((f, k) => this.rowFields.push({ name: f, kind: 'num', width: 8, obj: `c.n${k}` }));
    this.facetFields = [...schema.facets];
    if (schema.source.geo) {
      this.rowFields.push({ name: '_lat', kind: 'num', width: 8, obj: 'c.lat' });
      this.rowFields.push({ name: '_lng', kind: 'num', width: 8, obj: 'c.lng' });
    }
    this.facetSlots = this.facetFields.map(() => new Uint32Array(1024));
    this.facetVals = this.facetFields.map(() => new Map());
    this.facetCounts = this.facetFields.map(() => []);
    this.fmSinks = this.facetFields.map(() => null);
    this.strVals = this.sortFields.map(() => new Map());
    this.zoneFields = ['_stamp', ...this.sortFields];
    void this.lens;
  }

  get size(): number {
    return this.n;
  }

  private async open(): Promise<void> {
    if (this.opened) return;
    this.opened = true;
    this.sinks = { docs: new Sink(await this.store.writer(this.key('docs'))) };
    for (const f of this.rowFields) this.cols.set(f.name, new Sink(await this.store.writer(this.key(f.obj))));
  }

  private key(obj: string): string {
    return segKey(this.prefix, this.id, obj);
  }

  /** Adds the next document (insertion order). `stamp` defaults to stampBase + position. */
  async add(doc: Doc, stamp?: number): Promise<void> {
    await this.open();
    const s = this.schema;
    const i = this.n;
    if (i >= (this.o.maxDocs ?? 2 ** 31)) throw new Error(`segment ${this.id} is full (${i} documents)`);
    const id = docId(s, doc);
    const st = stamp ?? this.o.stampBase + i;
    if (st !== this.o.stampBase + i) this.dense = false;
    this.stamps.push(st);
    this.h1.push(hash53(id));
    this.h2.push(hash53(id, 0x5bd1e995));

    // Text fields → per-term field mask + tf.
    if (this.lensBuf.length < (i + 1) * this.nf) {
      const next = new Uint16Array(this.lensBuf.length * 2);
      next.set(this.lensBuf);
      this.lensBuf = next;
    }
    const perTerm = new Map<string, number[]>();
    for (let f = 0; f < this.nf; f++) {
      const toks = s.analyzer.terms(textOf(doc[s.textFields[f]!]));
      this.lensBuf[i * this.nf + f] = Math.min(65535, toks.length);
      this.sumLen[f]! += toks.length;
      for (const t of toks) {
        let tfs = perTerm.get(t);
        if (!tfs) perTerm.set(t, (tfs = new Array<number>(this.nf).fill(0)));
        tfs[f]!++;
      }
    }
    for (const [t, tfs] of perTerm) {
      const acc = this.acc(t);
      const before = acc.w.length;
      acc.w.varint(i - acc.last - 1);
      let mask = 0;
      for (let f = 0; f < this.nf; f++) if (tfs[f]) mask += 2 ** f;
      acc.w.varint(mask);
      for (let f = 0; f < this.nf; f++) if (tfs[f]) acc.w.varint(tfs[f]!);
      acc.last = i;
      acc.df++;
      this.accBytes += acc.w.length - before;
    }
    // Keyword terms (filters) and geo cells.
    for (const f of s.filterable)
      for (const v of new Set(valuesOf(doc[f]))) {
        const acc = this.acc(kwTerm(f, v));
        const before = acc.w.length;
        acc.w.varint(i - acc.last - 1);
        acc.last = i;
        acc.df++;
        this.accBytes += acc.w.length - before;
      }
    const pt = pointOf(s, doc);
    if (pt)
      for (const c of geoCells(pt[0], pt[1])) {
        const acc = this.acc(geoTerm(c));
        acc.w.varint(i - acc.last - 1);
        acc.last = i;
        acc.df++;
        this.accBytes += 2;
      }

    // Doc-value columns.
    const col = (name: string) => this.cols.get(name)!;
    col('_stamp')
      .w_()
      .u32(st - this.o.stampBase);
    await col('_stamp').after(4);
    const zone: number[] = [st];
    for (let k = 0; k < this.sortFields.length; k++) {
      const v = sortValue(doc[this.sortFields[k]!]);
      const cw = col(this.sortFields[k]!);
      const rw = cw.w_();
      if (typeof v === 'number') {
        rw.f64(v);
        for (const t of trieTerms(this.sortFields[k]!, v)) {
          const acc = this.acc(t);
          if (acc.last === i) continue;
          const before = acc.w.length;
          acc.w.varint(i - acc.last - 1);
          acc.last = i;
          acc.df++;
          this.accBytes += acc.w.length - before;
        }
        zone.push(v);
      } else if (typeof v === 'string') {
        const m = this.strVals[k]!;
        let ord = m.get(v);
        if (ord === undefined) m.set(v, (ord = m.size + 1));
        rw.u32(ord);
        rw.u32(STR_HI);
        zone.push(NaN);
      } else {
        rw.u32(0);
        rw.u32(NULL_HI);
        zone.push(NaN);
      }
      await cw.after(8);
    }
    for (let k = 0; k < this.facetFields.length; k++) {
      const vals = [...new Set(valuesOf(doc[this.facetFields[k]!]))];
      const m = this.facetVals[k]!;
      const counts = this.facetCounts[k]!;
      const ords = vals.map((v) => {
        let ord = m.get(v);
        if (ord === undefined) {
          m.set(v, (ord = m.size));
          counts.push(0);
        }
        counts[ord]!++;
        return ord;
      });
      let slot: number;
      if (ords.length === 0) slot = 0;
      else if (ords.length === 1) slot = ords[0]! + 1;
      else {
        let sink = this.fmSinks[k];
        if (!sink) sink = this.fmSinks[k] = new Sink(await this.store.writer(this.key(`fm.${k}`)));
        if (sink.size >= MULTI) throw new Error('multi-valued facet table exceeds 2 GiB');
        slot = MULTI + sink.size;
        const b = new ByteWriter(16);
        b.varint(ords.length);
        for (const o of ords) b.varint(o + 1);
        await sink.write(b.finish());
      }
      let arr = this.facetSlots[k]!;
      if (arr.length <= i) {
        const next = new Uint32Array(arr.length * 2);
        next.set(arr);
        this.facetSlots[k] = arr = next;
      }
      arr[i] = slot;
    }
    if (s.source.geo) {
      col('_lat')
        .w_()
        .f64(pt ? pt[0] : NaN);
      await col('_lat').after(8);
      col('_lng')
        .w_()
        .f64(pt ? pt[1] : NaN);
      await col('_lng').after(8);
    }
    this.zoneAdd(zone);

    // Stored document.
    this.pendingDocs.push(JSON.stringify(storedPart(s, doc)));
    if (this.pendingDocs.length === STORED_BLOCK) await this.flushDocs();
    this.n++;
    if (this.o.spill && this.accBytes >= (this.o.spillBytes ?? 256 << 20)) await this.spillRun();
  }

  private acc(t: string): Acc {
    let a = this.terms.get(t);
    if (!a) {
      a = { w: new ByteWriter(16), last: -1, df: 0 };
      this.terms.set(t, a);
      this.accBytes += 48 + t.length * 2;
    }
    return a;
  }

  private zoneAdd(vals: number[]): void {
    if (this.n % ZONE === 0) {
      this.flushZone();
      this.zoneMin = vals.map(() => Infinity);
      this.zoneMax = vals.map(() => -Infinity);
    }
    vals.forEach((v, k) => {
      if (Number.isNaN(v)) return;
      if (v < this.zoneMin[k]!) this.zoneMin[k] = v;
      if (v > this.zoneMax[k]!) this.zoneMax[k] = v;
    });
  }

  private flushZone(): void {
    if (!this.zoneMin.length) return;
    for (let k = 0; k < this.zoneMin.length; k++) {
      const lo = this.zoneMin[k]!;
      const hi = this.zoneMax[k]!;
      this.zones.push(lo === Infinity ? NaN : lo, hi === -Infinity ? NaN : hi);
    }
    this.zoneMin = [];
  }

  private async flushDocs(): Promise<void> {
    if (!this.pendingDocs.length) return;
    const block = await this.compress(utf8(`[${this.pendingDocs.join(',')}]`));
    await this.sinks.docs.write(block);
    this.docOffsets.push(this.sinks.docs.size);
    this.pendingDocs = [];
  }

  private async spillRun(): Promise<void> {
    const run = await this.o.spill!.create();
    const w = new ByteWriter(1 << 20);
    for (const t of [...this.terms.keys()].sort()) {
      const a = this.terms.get(t)!;
      w.str(t);
      const b = a.w.view_();
      w.varint(b.length);
      w.bytes(b);
      if (w.length >= 1 << 20) {
        await run.write(w.finish());
        w.reset();
      }
    }
    if (w.length) await run.write(w.finish());
    this.runs.push(await run.close());
    this.terms.clear();
    this.accBytes = 0;
  }

  /** Writes the remaining objects and returns the segment's metadata. */
  async finish(): Promise<SegmentMeta> {
    await this.open();
    const n = this.n;
    const nf = this.nf;
    await this.flushDocs();
    this.flushZone();
    const sizes: Record<string, number> = {};
    sizes.docs = await this.sinks.docs.close();
    for (const f of this.rowFields) sizes[f.obj] = await this.cols.get(f.name)!.close();
    // Facet columns: the narrowest width that holds every slot of this segment.
    for (let k = 0; k < this.facetFields.length; k++) {
      const slots = this.facetSlots[k]!.subarray(0, n);
      let max = 0;
      for (let x = 0; x < n; x++) if (slots[x]! > max) max = slots[x]!;
      const width: 1 | 2 | 4 = max < 0xff ? 1 : max < 0xffff ? 2 : 4;
      const obj = `c.f${k}`;
      const sink = new Sink(await this.store.writer(this.key(obj)));
      const chunk = 1 << 16;
      for (let a = 0; a < n; a += chunk) {
        const part = slots.subarray(a, Math.min(n, a + chunk));
        const out =
          width === 1
            ? Uint8Array.from(part)
            : width === 2
              ? new Uint8Array(Uint16Array.from(part).buffer)
              : new Uint8Array(Uint32Array.from(part).buffer);
        await sink.write(out);
      }
      sizes[obj] = await sink.close();
      this.rowFields.push({ name: this.facetFields[k]!, kind: 'facet', width, obj });
    }
    for (let k = 0; k < this.fmSinks.length; k++)
      if (this.fmSinks[k]) sizes[`fm.${k}`] = await this.fmSinks[k]!.close();

    const small = async (name: string, b: Uint8Array) => {
      await this.store.put(this.key(name), b);
      sizes[name] = b.length;
    };
    // docx: block offsets (f64).
    {
      const w = new ByteWriter(this.docOffsets.length * 8);
      for (const o of this.docOffsets) w.f64(o);
      await small('docx', w.finish());
    }
    // zones
    {
      const w = new ByteWriter(this.zones.length * 8 + 8);
      for (const v of this.zones) w.f64(v);
      await small('zones', w.finish());
    }
    // ids: (h1, h2, i) sorted; duplicates (same id added twice) keep the newest, older ones become tombstones.
    const order = Array.from({ length: n }, (_, k) => k);
    order.sort((a, b) => this.h1[a]! - this.h1[b]! || this.h2[a]! - this.h2[b]! || a - b);
    const dupes: number[] = [];
    {
      const perPage = Math.floor((64 << 10) / 20);
      const sink = new Sink(await this.store.writer(this.key('ids')));
      const idx = new ByteWriter(64);
      for (let k = 0; k < n; k++) {
        const i = order[k]!;
        if (k + 1 < n && this.h1[order[k + 1]!] === this.h1[i] && this.h2[order[k + 1]!] === this.h2[i])
          dupes.push(n - 1 - i);
        if (k % perPage === 0) idx.f64(this.h1[i]!);
        const w = sink.w_();
        w.f64(this.h1[i]!);
        w.f64(this.h2[i]!);
        w.u32(i);
        await sink.after(20);
      }
      sizes.ids = await sink.close();
      await small('idsx', idx.finish());
    }
    // facet value tables
    for (let k = 0; k < this.facetFields.length; k++) {
      const vals = [...this.facetVals[k]!.keys()];
      const counts = this.facetCounts[k]!;
      const top = vals
        .map((_, o) => o)
        .sort((a, b) => counts[b]! - counts[a]! || (vals[a]! < vals[b]! ? -1 : 1))
        .slice(0, 1000);
      await small(`fv.${k}`, stringTable(vals, [counts, top], top.length));
    }
    const strings: string[] = [];
    for (let k = 0; k < this.sortFields.length; k++) {
      const m = this.strVals[k]!;
      if (!m.size) continue;
      const vals = [...m.keys()];
      const byValue = vals.map((_, o) => o).sort((a, b) => (vals[a]! < vals[b]! ? -1 : vals[a]! > vals[b]! ? 1 : 0));
      const rank = new Array<number>(vals.length);
      byValue.forEach((o, r) => (rank[o] = r));
      await small(`sv.${k}`, stringTable(vals, [rank], 0));
      strings.push(this.sortFields[k]!);
    }

    // Postings + dictionary + typo vocabulary, term by term in sorted order.
    const avgLen = this.sumLen.map((x) => (n ? x / n : 0) || 1);
    const weights = [...this.schema.weights];
    const post = new Sink(await this.store.writer(this.key('post')));
    const dictSink = new Sink(await this.store.writer(this.key('dict')));
    const dict = new DictWriter((b) => dictSink.write(b));
    const typo = new TypoCollector(this.o.typoGroup ?? 2048, n >= 1000 ? 2 : 1);
    const lens = this.lensBuf;
    const enc = new ByteWriter(1 << 16);
    const k1 = BM25_K1;
    const b = BM25_B;
    for await (const [term, chunks] of this.mergedTerms()) {
      const text = isTextTerm(term);
      // Decode raw records (insertion order), then reverse into local numbering (newest first).
      const iDocs: number[] = [];
      const masks: number[] = [];
      const tfs: number[] = [];
      for (const c of chunks) {
        const r = new ByteReader(c);
        let last = -1;
        while (!r.done) {
          const i = last + 1 + r.varint();
          last = i;
          iDocs.push(i);
          if (text) {
            const m = r.varint();
            masks.push(m);
            let mm = m;
            for (let f = 0; mm; f++, mm = Math.floor(mm / 2)) {
              if (!(mm & 1)) continue;
              const tf = r.varint();
              const len = lens[i * nf + f]!;
              tfs.push(quantizeTfn((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * len) / avgLen[f]!))));
            }
          }
        }
      }
      const df = iDocs.length;
      const docs = new Int32Array(df);
      for (let k = 0; k < df; k++) docs[k] = n - 1 - iDocs[df - 1 - k]!;
      let rMasks: Int32Array | undefined;
      let rTfns: Uint8Array | undefined;
      if (text) {
        rMasks = new Int32Array(df);
        rTfns = new Uint8Array(tfs.length);
        // tfn positions per original doc
        let p = tfs.length;
        let q = 0;
        for (let k = df - 1; k >= 0; k--) {
          const m = masks[k]!;
          let bits = 0;
          for (let mm = m; mm; mm = Math.floor(mm / 2)) bits += mm & 1;
          p -= bits;
          rMasks[df - 1 - k] = m;
          for (let x = 0; x < bits; x++) rTfns[q++] = tfs[p + x]!;
        }
      }
      enc.reset();
      let maxImpact: number;
      if (!text && useBitmap(df, n)) {
        const bits = new Uint8Array(Math.ceil(n / 8));
        for (let k = 0; k < df; k++) bits[docs[k]! >> 3]! |= 1 << (docs[k]! & 7);
        enc.bytes(bits);
        maxImpact = BITMAP;
      } else maxImpact = encodePostings({ docs, masks: rMasks, tfns: rTfns }, nf, weights, enc).maxImpact;
      await post.write(enc.view_());
      await dict.add(term, df, enc.length, maxImpact);
      if (text) typo.add(term, df);
    }
    sizes.post = await post.close();
    const d = await dict.finish();
    sizes.dict = await dictSink.close();
    await small('typo', typo.encode());
    for (const r of this.runs) await r.remove();

    // Tombstones for ids added twice within this segment.
    let deletes: SegmentMeta['deletes'];
    if (dupes.length) {
      dupes.sort((x, y) => x - y);
      const key = `del.0`;
      const w = new ByteWriter(dupes.length * 4);
      for (const x of dupes) w.u32(x);
      await small(key, w.finish());
      deletes = { key, count: dupes.length, pages: pageFirsts(dupes) };
    }

    return {
      id: this.id,
      docs: n,
      deleted: dupes.length,
      stampMin: this.stamps.length ? Math.min(this.stamps[0]!, this.o.stampBase) : this.o.stampBase,
      stampMax: this.stamps.length ? this.stamps[n - 1]! : this.o.stampBase - 1,
      dense: this.dense,
      avgLen,
      weights,
      sizes,
      dict: { root: d.root, levels: d.levels, terms: d.terms, interior: d.interior },
      rows: { fields: this.rowFields },
      zones: this.zoneFields,
      facets: this.facetFields.map((f, k) => ({
        field: f,
        values: this.facetVals[k]!.size,
        top: Math.min(1000, this.facetVals[k]!.size),
      })),
      strings,
      trie: true,
      ...(deletes ? { deletes } : {}),
      created: Date.now(),
    };
  }

  /** Terms in sorted order with their raw posting chunks from every run (run order = insertion order). */
  private async *mergedTerms(): AsyncGenerator<[string, Uint8Array[]]> {
    const sources: Array<AsyncIterator<[string, Uint8Array]>> = this.runs.map((r) =>
      runRecords(r)[Symbol.asyncIterator](),
    );
    const mem = [...this.terms.keys()].sort();
    let mi = 0;
    const terms = this.terms;
    sources.push(
      (async function* () {
        for (; mi < mem.length; mi++) yield [mem[mi]!, terms.get(mem[mi]!)!.w.view_()] as [string, Uint8Array];
      })(),
    );
    const heads: Array<[string, Uint8Array] | null> = await Promise.all(
      sources.map(async (s) => (await s.next()).value ?? null),
    );
    for (;;) {
      let min: string | null = null;
      for (const h of heads) if (h && (min === null || h[0] < min)) min = h[0];
      if (min === null) return;
      const chunks: Uint8Array[] = [];
      for (let k = 0; k < heads.length; k++) {
        const h = heads[k];
        if (h && h[0] === min) {
          chunks.push(h[1]);
          const nx = await sources[k]!.next();
          heads[k] = nx.done ? null : nx.value;
        }
      }
      yield [min, chunks];
    }
  }
}

/** Reads `[str term][varint len][bytes]` records from a run's chunk stream. */
async function* runRecords(run: SpillRun): AsyncGenerator<[string, Uint8Array]> {
  let buf = new Uint8Array(0);
  for await (const chunk of run.read()) {
    const joined = new Uint8Array(buf.length + chunk.length);
    joined.set(buf);
    joined.set(chunk, buf.length);
    buf = joined;
    let pos = 0;
    for (;;) {
      const r = new ByteReader(buf, pos);
      try {
        const term = r.str();
        const len = r.varint();
        if (r.pos + len > buf.length) break;
        const bytes = buf.slice(r.pos, r.pos + len);
        pos = r.pos + len;
        yield [term, bytes];
      } catch {
        break;
      }
    }
    buf = buf.slice(pos);
  }
}

/** `[u32 n][u32 nTop][u32 offsets × (n+1)][u32 columns × n …][u32 top × nTop][utf8 blob]`. */
function stringTable(vals: string[], cols: number[][], nTop: number): Uint8Array {
  const blobs = vals.map(utf8);
  const w = new ByteWriter(64 + vals.length * (8 + 4 * cols.length));
  w.u32(vals.length);
  w.u32(nTop);
  let off = 0;
  w.u32(0);
  for (const bl of blobs) {
    off += bl.length;
    w.u32(off);
  }
  for (const col of cols)
    for (let k = 0; k < (col.length === vals.length ? vals.length : col.length); k++) w.u32(col[k]!);
  for (const bl of blobs) w.bytes(bl);
  return w.finish();
}

/** First value of every 64 KiB page of a sorted u32 array. */
export function pageFirsts(sorted: readonly number[]): number[] {
  const per = (64 << 10) / 4;
  const out: number[] = [];
  for (let k = 0; k < sorted.length; k += per) out.push(sorted[k]!);
  return out;
}

/** Keeps the most frequent terms per (first character, length) group for typo candidates. */
class TypoCollector {
  private readonly groups = new Map<string, Array<[string, number]>>();
  constructor(
    private readonly max: number,
    private readonly minDf: number,
  ) {}
  add(term: string, df: number): void {
    if (term.length < 4 || term.length > 40 || df < this.minDf) return;
    // Groups by (first letter, length), and by (second letter, length) for typos in the first letter.
    for (const key of [`${term[0]}${term.length}`, `~${term[1]}${term.length}`]) {
      let g = this.groups.get(key);
      if (!g) this.groups.set(key, (g = []));
      g.push([term, df]);
      if (g.length > this.max * 2) {
        g.sort((a, b) => b[1] - a[1]);
        g.length = this.max;
      }
    }
  }
  /** `[u32 indexLength][index JSON: {group: [offset, length]}][group JSON arrays]`. */
  encode(): Uint8Array {
    const parts: Uint8Array[] = [];
    const index: Record<string, [number, number]> = {};
    let off = 0;
    for (const [k, g] of this.groups) {
      g.sort((a, b) => b[1] - a[1]);
      if (g.length > this.max) g.length = this.max;
      const b = utf8(JSON.stringify(g));
      index[k] = [off, b.length];
      off += b.length;
      parts.push(b);
    }
    const ib = utf8(JSON.stringify(index));
    const w = new ByteWriter(4 + ib.length + off);
    w.u32(ib.length);
    w.bytes(ib);
    for (const p of parts) w.bytes(p);
    return w.finish();
  }
}
