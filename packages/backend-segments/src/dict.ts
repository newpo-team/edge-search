/**
 * Term dictionary: a static B-tree written bottom-up from sorted terms. Leaves hold front-coded terms with their
 * document frequency, postings length and max impact (postings offsets are implied: postings are laid out in
 * dictionary order); interior nodes hold the first term of each child. Nodes are ≈ 16 KiB, so a lookup reads one
 * node per level (2–3 levels up to hundreds of millions of terms), and a prefix scan walks adjacent leaves.
 *
 * ```
 * node:     u32 byteLength, u8 kind (0 leaf, 1 interior), varint count, …
 * leaf:     f64 firstPostingsOffset, then per term: varint shared, varint suffixLength, suffix, varint df,
 *           varint postingsLength, u16 maxImpact
 * interior: per child: varint keyLength, key, varint offset, varint length
 * ```
 *
 * @module
 */
import { ByteReader, ByteWriter, fromUtf8, utf8 } from './bytes.js';
import { DICT_NODE } from './format.js';
import type { PageReader } from './pages.js';

export interface DictEntry {
  term: string;
  df: number;
  /** Offset and length of the postings in `post`. */
  off: number;
  len: number;
  maxImpact: number;
}

/** Writes dictionary nodes to a byte sink as terms arrive in sorted order. */
export class DictWriter {
  private leaf = new ByteWriter(DICT_NODE + 1024);
  private count = 0;
  private prev: Uint8Array = new Uint8Array(0);
  private first: string | null = null;
  private leafPostStart = 0;
  private postPos = 0;
  private pos = 0;
  private children: Array<{ key: string; off: number; len: number }> = [];
  terms = 0;

  constructor(private readonly sink: (b: Uint8Array) => Promise<void>) {}

  async add(term: string, df: number, postLen: number, maxImpact: number): Promise<void> {
    const t = utf8(term);
    if (this.count === 0) {
      this.first = term;
      this.leafPostStart = this.postPos;
      this.prev = new Uint8Array(0);
    }
    let shared = 0;
    const max = Math.min(t.length, this.prev.length, 255);
    while (shared < max && t[shared] === this.prev[shared]) shared++;
    this.leaf.varint(shared);
    this.leaf.varint(t.length - shared);
    this.leaf.bytes(t.subarray(shared));
    this.leaf.varint(df);
    this.leaf.varint(postLen);
    this.leaf.u16(maxImpact);
    this.prev = t;
    this.count++;
    this.terms++;
    this.postPos += postLen;
    if (this.leaf.length >= DICT_NODE) await this.flushLeaf();
  }

  private async flushLeaf(): Promise<void> {
    if (!this.count) return;
    const head = new ByteWriter(32);
    const body = this.leaf.view_();
    head.u32(0);
    head.u8(0);
    head.varint(this.count);
    head.f64(this.leafPostStart);
    const node = new Uint8Array(head.length + body.length);
    node.set(head.view_());
    node.set(body, head.length);
    new DataView(node.buffer).setUint32(0, node.length, true);
    await this.sink(node);
    this.children.push({ key: this.first!, off: this.pos, len: node.length });
    this.pos += node.length;
    this.leaf.reset();
    this.count = 0;
  }

  /** Writes the interior levels; returns the root node location and the number of levels. */
  async finish(): Promise<{ root: [number, number]; levels: number; terms: number; interior: [number, number] }> {
    await this.flushLeaf();
    const interiorStart = this.pos;
    if (!this.children.length) {
      // Empty dictionary: one empty leaf.
      this.first = '';
      this.count = 0;
      const head = new ByteWriter(32);
      head.u32(0);
      head.u8(0);
      head.varint(0);
      head.f64(0);
      const node = head.finish();
      new DataView(node.buffer).setUint32(0, node.length, true);
      await this.sink(node);
      return { root: [this.pos, node.length], levels: 1, terms: 0, interior: [this.pos, this.pos + node.length] };
    }
    let level = this.children;
    let levels = 1;
    while (level.length > 1) {
      const next: typeof level = [];
      let w = new ByteWriter(DICT_NODE + 1024);
      let n = 0;
      let firstKey = '';
      const flush = async () => {
        if (!n) return;
        const head = new ByteWriter(16);
        head.u32(0);
        head.u8(1);
        head.varint(n);
        const node = new Uint8Array(head.length + w.length);
        node.set(head.view_());
        node.set(w.view_(), head.length);
        new DataView(node.buffer).setUint32(0, node.length, true);
        await this.sink(node);
        next.push({ key: firstKey, off: this.pos, len: node.length });
        this.pos += node.length;
        w = new ByteWriter(DICT_NODE + 1024);
        n = 0;
      };
      for (const c of level) {
        if (!n) firstKey = c.key;
        w.str(c.key);
        w.varint(c.off);
        w.varint(c.len);
        n++;
        if (w.length >= DICT_NODE) await flush();
      }
      await flush();
      level = next;
      levels++;
    }
    const root = level[0]!;
    return {
      root: [root.off, root.len],
      levels,
      terms: this.terms,
      interior: [interiorStart, Math.max(this.pos, root.off + root.len)],
    };
  }
}

type Leaf = { kind: 0; entries: DictEntry[]; end: number };
type Interior = { kind: 1; keys: string[]; offs: number[]; lens: number[] };

function parseNode(b: Uint8Array, at: number): Leaf | Interior {
  const r = new ByteReader(b);
  const len = r.u32();
  const kind = r.u8();
  const count = r.varint();
  if (kind === 1) {
    const keys: string[] = [];
    const offs: number[] = [];
    const lens: number[] = [];
    for (let i = 0; i < count; i++) {
      keys.push(r.str());
      offs.push(r.varint());
      lens.push(r.varint());
    }
    return { kind: 1, keys, offs, lens };
  }
  let off = r.f64();
  const entries: DictEntry[] = [];
  let prev: Uint8Array = new Uint8Array(0);
  for (let i = 0; i < count; i++) {
    const shared = r.varint();
    const sl = r.varint();
    const t = new Uint8Array(shared + sl);
    t.set(prev.subarray(0, shared));
    t.set(r.bytes(sl), shared);
    prev = t;
    const df = r.varint();
    const pl = r.varint();
    const maxImpact = r.u16();
    entries.push({ term: fromUtf8(t), df, off, len: pl, maxImpact });
    off += pl;
  }
  return { kind: 0, entries, end: at + len };
}

/** Reads a segment's dictionary through a page reader. */
export class DictReader {
  constructor(
    private readonly pages: PageReader,
    private readonly key: string,
    private readonly root: [number, number],
    private readonly size: number,
  ) {}

  /** Reads every interior node in one ranged read (they are contiguous after the leaves), so lookups need one leaf read. */
  async warm(interior: [number, number] | undefined): Promise<void> {
    if (!interior || interior[1] - interior[0] > this.pages.budget / 8) return;
    await this.pages.prefetch(this.key, interior[0], interior[1]);
  }

  private async node(off: number, len: number): Promise<Leaf | Interior> {
    return parseNode(await this.pages.read(this.key, off, off + len), off);
  }

  /** The leaf that would contain `term`. */
  private async leafFor(term: string): Promise<Leaf> {
    let n = await this.node(this.root[0], this.root[1]);
    while (n.kind === 1) {
      let i = 0;
      // last child whose first key ≤ term
      let lo = 0;
      let hi = n.keys.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (n.keys[mid]! <= term) {
          i = mid;
          lo = mid + 1;
        } else hi = mid - 1;
      }
      n = await this.node(n.offs[i]!, n.lens[i]!);
    }
    return n;
  }

  async lookup(term: string): Promise<DictEntry | null> {
    const leaf = await this.leafFor(term);
    let lo = 0;
    let hi = leaf.entries.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const t = leaf.entries[mid]!.term;
      if (t === term) return leaf.entries[mid]!;
      if (t < term) lo = mid + 1;
      else hi = mid - 1;
    }
    return null;
  }

  /** Terms starting with `prefix`, in order, scanning at most `maxScan` entries. */
  async prefix(prefix: string, maxScan: number): Promise<{ entries: DictEntry[]; truncated: boolean }> {
    let leaf: Leaf | null = await this.leafFor(prefix);
    const out: DictEntry[] = [];
    let scanned = 0;
    while (leaf) {
      for (const e of leaf.entries) {
        if (e.term < prefix) continue;
        if (!e.term.startsWith(prefix)) return { entries: out, truncated: false };
        if (++scanned > maxScan) return { entries: out, truncated: true };
        out.push(e);
      }
      // Leaves are contiguous: the next one starts where this one ends (interior nodes come after all leaves).
      if (leaf.end >= this.size) break;
      const next = await this.pages.read(this.key, leaf.end, Math.min(this.size, leaf.end + 5));
      if (next[4] !== 0) break;
      const len = new DataView(next.buffer, next.byteOffset).getUint32(0, true);
      const n = await this.node(leaf.end, len);
      leaf = n.kind === 0 ? n : null;
    }
    return { entries: out, truncated: false };
  }
}
