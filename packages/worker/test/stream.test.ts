// Streaming I/O on the real platform (Miniflare's R2 with multipart uploads): exports and ingestion of objects larger
// than any buffer the worker allows itself, memory snapshots in format v3, and request body limits.
import { env, SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { gunzipStream, MIN_PART_SIZE, readLines, type BlobStore, type Doc } from '@edge-search/core';
import { products } from '@edge-search/core/testing';
import { exportIndex, ingestObject } from '../src/ingest.js';
import type { OpenedIndex } from '../src/open.js';

const E = env as unknown as { DATA: R2Bucket };
const bucket = E.DATA as unknown as BlobStore;
const admin = { authorization: 'Bearer admin-key-2' };
const call = (path: string, init: RequestInit = {}) => SELF.fetch(`https://search.test${path}`, init);

/** Pseudo-random text that gzip can't shrink much (so the compressed export spans several parts). */
function noise(seed: number, n: number): string {
  let x = seed >>> 0 || 1;
  let s = '';
  for (let i = 0; i < n; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    s += String.fromCharCode(48 + ((x >>> 0) % 75));
  }
  return s;
}

/** An index stand-in: exports `docs` synthetic documents page by page and counts what gets upserted. */
function fakeIndex(docs: number, size: number): OpenedIndex & { upserts: number[] } {
  const upserts: number[] = [];
  return {
    name: 'fake',
    config: { backend: 'memory', bucket: 'DATA', source: 'x/', schema: { id: 'id', fields: { t: {} } } },
    shardCount: 1,
    upserts,
    index: {
      async upsert(d: Iterable<Doc>) {
        const n = [...d].length;
        upserts.push(n);
        return { count: n };
      },
    } as unknown as OpenedIndex['index'],
    stats: async () => ({}),
    maintain: async () => ({}),
    exportPage: async () => ({ docs: [], next: null }),
    async *exportPages() {
      for (let i = 0; i < docs; i += 500)
        yield {
          shard: 0,
          docs: Array.from({ length: Math.min(500, docs - i) }, (_, k) => ({ id: `d${i + k}`, t: noise(i + k, size) })),
        };
    },
  };
}

describe('streaming exports and ingestion through R2', () => {
  it('exports an object larger than one upload part (multipart) and ingests it back in bounded batches', async () => {
    const docs = 6000;
    const ix = fakeIndex(docs, 2000); // ~12 MB of JSON, ~10 MB gzipped: 2 parts of 5 MiB
    const ex = await exportIndex(bucket, ix, { prefix: 'stream/export', partSize: MIN_PART_SIZE });
    expect(ex).toEqual({ docs, keys: ['stream/export/shard-000-00000.ndjson.gz'] });
    const head = await E.DATA.head(ex.keys[0]!);
    expect(head!.size).toBeGreaterThan(MIN_PART_SIZE); // so it went through a multipart upload
    expect(head!.httpMetadata?.contentEncoding).toBe('gzip');

    // Read it back as a stream: every line is a document, in order.
    const obj = await E.DATA.get(ex.keys[0]!);
    let n = 0;
    for await (const line of readLines(obj!.body.pipeThrough(gunzipStream()))) {
      if (!line) continue;
      expect((JSON.parse(line) as Doc).id).toBe(`d${n}`);
      n++;
    }
    expect(n).toBe(docs);

    // Ingestion batches by bytes too: 2,000-character documents, 1 MB batches → ~500 documents per upsert.
    const sink = fakeIndex(0, 0);
    const r = await ingestObject(bucket, ex.keys[0]!, sink, 2000, 1024 * 1024);
    expect(r.docs).toBe(docs);
    expect(Math.max(...sink.upserts)).toBeLessThanOrEqual(530);
    expect(sink.upserts.length).toBeGreaterThan(10);
  });

  it('splits exports by docsPerObject and writes a manifest', async () => {
    const ex = await exportIndex(bucket, fakeIndex(1200, 10), { prefix: 'stream/small', docsPerObject: 500 });
    expect(ex.keys).toEqual([0, 1, 2].map((p) => `stream/small/shard-000-0000${p}.ndjson.gz`));
    const manifest = (await (await E.DATA.get('stream/small/manifest.json'))!.json()) as { docs: number };
    expect(manifest.docs).toBe(1200);
  });

  it('names the bad line of a malformed ingest object', async () => {
    await E.DATA.put('stream/bad.ndjson', '{"id":"a"}\n{oops\n');
    await expect(ingestObject(bucket, 'stream/bad.ndjson', fakeIndex(0, 0))).rejects.toThrow(
      /bad\.ndjson: NDJSON line 2/,
    );
  });
});

describe('memory snapshots on R2', () => {
  it('writes format v3 (gzipped NDJSON) and serves from it', async () => {
    await E.DATA.put('sources/catalog/part-1.ndjson', products.map((p) => JSON.stringify(p)).join('\n'));
    const snap = (await (await call('/v1/indexes/catalog/snapshot', { method: 'POST', headers: admin })).json()) as {
      version: string;
      docs: number;
    };
    expect(snap.docs).toBe(6);
    const obj = await E.DATA.get(`catalog/${snap.version}/memory.json.gz`);
    expect(obj!.customMetadata?.format).toBe('3');
    const lines: string[] = [];
    for await (const l of readLines(obj!.body.pipeThrough(gunzipStream()))) lines.push(l);
    expect(JSON.parse(lines[0]!)).toMatchObject({ v: 3, backend: 'memory', docs: 6 });
    expect(JSON.parse(lines.at(-2)!)).toHaveProperty('p');
  });
});

describe('request body limits (maxBodyBytes = 256 KiB in the test config)', () => {
  const big = JSON.stringify(Array.from({ length: 3000 }, (_, i) => ({ ...products[0]!, id: `big-${i}` })));

  it('rejects an oversized body by Content-Length before reading it', async () => {
    const r = await call('/v1/indexes/products/documents', {
      method: 'POST',
      headers: { ...admin, 'content-type': 'application/json' },
      body: big,
    });
    expect(r.status).toBe(413);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe('too_large');
  });

  it('enforces the limit on streamed bodies without a Content-Length (JSON and NDJSON)', async () => {
    const stream = (text: string) => {
      const bytes = new TextEncoder().encode(text);
      let off = 0;
      return new ReadableStream<Uint8Array>({
        pull(c) {
          if (off >= bytes.length) return c.close();
          c.enqueue(bytes.slice(off, off + 16 * 1024));
          off += 16 * 1024;
        },
      });
    };
    const ndjson = Array.from({ length: 3000 }, (_, i) => JSON.stringify({ ...products[0]!, id: `nd-${i}` })).join(
      '\n',
    );
    for (const [type, text] of [
      ['application/json', big],
      ['application/x-ndjson', ndjson],
    ] as const) {
      const r = await call('/v1/indexes/products/documents', {
        method: 'POST',
        headers: { ...admin, 'content-type': type },
        body: stream(text),
        duplex: 'half',
      } as RequestInit);
      expect(r.status).toBe(413);
    }
    const search = await call('/v1/indexes/products/search', {
      method: 'POST',
      headers: { ...admin, 'content-type': 'application/json' },
      body: stream(JSON.stringify({ q: 'x'.repeat(300 * 1024) })),
      duplex: 'half',
    } as RequestInit);
    expect(search.status).toBe(413);
  });

  it('accepts streamed NDJSON under the limit', async () => {
    const ndjson = products.map((p) => JSON.stringify({ ...p, id: `ok-${p.id}` })).join('\n') + '\n';
    const r = await call('/v1/indexes/products/documents', {
      method: 'POST',
      headers: { ...admin, 'content-type': 'application/x-ndjson' },
      body: ndjson,
    });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { count: number }).count).toBe(6);
  });
});
