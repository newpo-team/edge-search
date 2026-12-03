import { describe, expect, it } from 'vitest';
import {
  BlobWriter,
  bytesStream,
  concat,
  gunzip,
  limitBytes,
  ndjsonStream,
  putStream,
  readBounded,
  readLines,
  readNdjson,
  readNdjsonObject,
  type BlobStore,
} from '../src/index.js';

/** A stream that delivers `text` in chunks of `size` bytes (splitting multi-byte characters). */
function chunked(text: string, size: number): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  let off = 0;
  return new ReadableStream({
    pull(c) {
      if (off >= bytes.length) return c.close();
      c.enqueue(bytes.slice(off, off + size));
      off += size;
    },
  });
}

async function all<T>(g: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of g) out.push(x);
  return out;
}

/** A Map-backed store with R2-style multipart uploads; records every part size and the largest single write. */
export function multipartStore(o: { multipart?: boolean; failPart?: number } = {}) {
  const m = new Map<string, Uint8Array>();
  const partSizes: number[] = [];
  let aborted = 0;
  const store: BlobStore = {
    async get(k) {
      const v = m.get(k);
      return v ? { arrayBuffer: async () => v.slice().buffer as ArrayBuffer, body: bytesStream(v.slice()) } : null;
    },
    async put(k, v) {
      m.set(k, typeof v === 'string' ? new TextEncoder().encode(v) : new Uint8Array(v as Uint8Array));
    },
  };
  if (o.multipart !== false)
    store.createMultipartUpload = async (k) => {
      const parts = new Map<number, Uint8Array>();
      return {
        async uploadPart(n, data) {
          if (n === o.failPart) throw new Error('part upload failed');
          partSizes.push(data.byteLength);
          parts.set(n, data.slice());
          return { partNumber: n, etag: `e${n}` };
        },
        async complete(list) {
          m.set(k, concat(list.map((p) => parts.get(p.partNumber)!)));
        },
        async abort() {
          aborted++;
        },
      };
    };
  return { store, m, partSizes, aborted: () => aborted };
}

describe('readLines / readNdjson', () => {
  it('splits lines across chunk and UTF-8 boundaries, CRLF and a last line without newline', async () => {
    const text = 'α,β\r\n{"x":"视频"}\n\nlast';
    for (const size of [1, 2, 3, 7, 100])
      expect(await all(readLines(chunked(text, size)))).toEqual(['α,β', '{"x":"视频"}', '', 'last']);
  });

  it('rejects a line longer than maxLineLength instead of buffering it', async () => {
    await expect(all(readLines(chunked('x'.repeat(5000), 64), { maxLineLength: 1000 }))).rejects.toThrow(
      /longer than 1000/,
    );
    await expect(
      all(readLines(chunked('ok\n' + 'y'.repeat(3000) + '\n', 64), { maxLineLength: 1000 })),
    ).rejects.toThrow(/line 2/);
  });

  it('parses NDJSON and names the bad line', async () => {
    expect(await all(readNdjson(chunked('{"a":1}\n\n{"a":2}\n', 3)))).toEqual([{ a: 1 }, { a: 2 }]);
    await expect(all(readNdjson(chunked('{"a":1}\n{oops\n', 4)))).rejects.toThrow(/NDJSON line 2/);
  });
});

describe('ndjsonStream', () => {
  it('serializes lazily: the source advances only as the consumer pulls', async () => {
    let produced = 0;
    function* gen() {
      for (let i = 0; i < 100_000; i++) {
        produced++;
        yield { i, pad: 'x'.repeat(100) };
      }
    }
    const reader = ndjsonStream(gen(), { chunkChars: 10_000 }).getReader();
    const first = await reader.read();
    expect(first.value!.byteLength).toBeGreaterThanOrEqual(10_000);
    expect(produced).toBeLessThan(200); // ~100 records, not 100k
    await reader.cancel();
  });

  it('round-trips through readNdjson (strings pass through as lines)', async () => {
    const recs = [{ a: 1 }, 'raw-not-json-checked', { b: [1, 2] }];
    const back = await all(readLines(ndjsonStream(recs)));
    expect(back).toEqual(['{"a":1}', 'raw-not-json-checked', '{"b":[1,2]}']);
  });
});

describe('bounded reads', () => {
  it('readBounded stops at the limit; limitBytes errors the stream', async () => {
    expect(new TextDecoder().decode(await readBounded(chunked('hello', 2), 5))).toBe('hello');
    await expect(readBounded(chunked('x'.repeat(100), 10), 50, () => new Error('too big'))).rejects.toThrow('too big');
    const s = chunked('{"a":1}\n'.repeat(100), 16).pipeThrough(limitBytes(100, () => new Error('over')));
    await expect(all(readNdjson(s))).rejects.toThrow('over');
  });
});

describe('putStream / BlobWriter', () => {
  const data = new Uint8Array(10_500).map((_, i) => i % 251);

  it('uploads equal-size parts holding at most one part, and a single put when it fits', async () => {
    const t = multipartStore();
    const r = await putStream(t.store, 'big', chunked(new TextDecoder('latin1').decode(data), 777), { partSize: 1024 });
    // latin1 decode + UTF-8 encode changes bytes; compare to what was streamed
    expect(r.parts).toBe(Math.ceil(r.bytes / 1024));
    expect(t.partSizes.slice(0, -1).every((n) => n === 1024)).toBe(true);
    expect(t.partSizes.at(-1)).toBeLessThanOrEqual(1024);
    const small = await putStream(t.store, 'small', bytesStream(data.subarray(0, 500)), { partSize: 1024 });
    expect(small).toEqual({ bytes: 500, parts: 0 });
    expect(t.m.get('small')).toEqual(data.subarray(0, 500));
  });

  it('writes exact bytes through multipart and through the buffered fallback', async () => {
    for (const multipart of [true, false]) {
      const t = multipartStore({ multipart });
      const s = new ReadableStream<Uint8Array>({
        start(c) {
          for (let i = 0; i < data.length; i += 333) c.enqueue(data.slice(i, i + 333));
          c.close();
        },
      });
      const r = await putStream(t.store, 'k', s, { partSize: 1024 });
      expect(t.m.get('k')).toEqual(data);
      expect(r.parts).toBe(multipart ? 11 : 0);
    }
  });

  it('BlobWriter gzips text incrementally into parts and reads back as NDJSON', async () => {
    const t = multipartStore();
    const w = new BlobWriter(t.store, 'x.ndjson.gz', { gzip: true, partSize: 2048 });
    const n = 5000;
    for (let i = 0; i < n; i++) await w.write(JSON.stringify({ i, r: Math.random().toString(36) }) + '\n');
    const r = await w.close();
    expect(r.parts).toBeGreaterThan(5);
    expect(Math.max(...t.partSizes)).toBe(2048);
    const back = await all(readNdjsonObject<{ i: number }>(t.store, 'x.ndjson.gz'));
    expect(back.map((d) => d.i)).toEqual(Array.from({ length: n }, (_, i) => i));
    expect((await gunzip(t.m.get('x.ndjson.gz')!)).byteLength).toBeGreaterThan(n * 20);
  });

  it('surfaces an upload failure to the writer and aborts the multipart upload', async () => {
    const t = multipartStore({ failPart: 2 });
    const w = new BlobWriter(t.store, 'k', { partSize: 1024 });
    await expect(
      (async () => {
        for (let i = 0; i < 10_000; i++) await w.write('x'.repeat(100));
        await w.close();
      })(),
    ).rejects.toThrow('part upload failed');
    expect(t.aborted()).toBe(1);
    expect(t.m.has('k')).toBe(false);
  });
});
