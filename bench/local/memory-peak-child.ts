// One measured operation on a memory-index snapshot, run in a child process with a capped V8 heap by
// memory-peak.ts and bench/test/memory-peak.test.ts. Prints one JSON line; dies with an OOM when the heap is too small.
//
//   node --import tsx --expose-gc --max-old-space-size=<MB> bench/local/memory-peak-child.ts <mode> <snapshot file>
//
// Modes: v2-load, v3-load (load the file), v2-save, v3-save (load it with v3, then serialize + gzip + "upload").
import { createReadStream, readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { gunzipStream, gunzipText, gzip, type BlobStore } from '@edge-search/core';
import { MemoryIndex, type MemorySnapshot } from '@edge-search/memory';
import { jobSchema, type Job } from '../generator/jobs.ts';

const [mode, file] = process.argv.slice(2) as [string, string];
const gc = (globalThis as { gc?: () => void }).gc ?? (() => {});
const heap = () => (gc(), process.memoryUsage().heapUsed);

/** An R2 stand-in that discards the bytes (multipart, like R2). */
const sink: BlobStore & { bytes: number } = {
  bytes: 0,
  async get() {
    return null;
  },
  async put(_k, v) {
    sink.bytes += typeof v === 'string' ? v.length : (v as Uint8Array).byteLength;
  },
  async createMultipartUpload() {
    return {
      async uploadPart(n: number, data: Uint8Array) {
        sink.bytes += data.byteLength;
        return { partNumber: n, etag: String(n) };
      },
      async complete() {},
    };
  },
};

const v3 = () =>
  MemoryIndex.fromStream<Job>(
    jobSchema,
    (Readable.toWeb(createReadStream(file)) as ReadableStream<Uint8Array>).pipeThrough(gunzipStream()),
    sink,
  );

const base = heap();
let ix: MemoryIndex<Job>;
let external = 0;
if (mode === 'v2-load') {
  // what loadSnapshot + fromSnapshot did: the whole object as bytes, then text, then one parsed object
  const bytes = readFileSync(file);
  const text = await gunzipText(bytes);
  // also held, outside the V8 heap (not limited by --max-old-space-size, but counted by a Workers isolate): the
  // compressed bytes and, inside gunzipText, the decompressed bytes
  external = (bytes.byteLength + Buffer.byteLength(text)) / 2 ** 20;
  ix = MemoryIndex.fromSnapshot<Job>(jobSchema, JSON.parse(text) as MemorySnapshot<Job>, sink);
} else if (mode === 'v3-load') {
  ix = await v3();
} else {
  ix = await v3();
  const loaded = heap();
  if (mode === 'v2-save') await sink.put('k', await gzip(JSON.stringify(ix.toSnapshot())));
  else if (mode === 'v3-save') await ix.snapshot();
  else throw new Error(`unknown mode ${mode}`);
  console.log(JSON.stringify({ mode, ok: true, indexMB: (loaded - base) / 2 ** 20, wroteMB: sink.bytes / 2 ** 20 }));
  process.exit(0);
}
console.log(
  JSON.stringify({ mode, ok: true, docs: await ix.count(), indexMB: (heap() - base) / 2 ** 20, externalMB: external }),
);
