/**
 * Bulk ingestion and exports through R2.
 *
 * Ingestion: put NDJSON (optionally gzipped) objects in R2, then `POST /v1/indexes/:name/ingest {"prefix": …}`. The
 * worker lists the objects and enqueues one message per object; the queue consumer streams each object, parses it
 * line by line and upserts in batches (shard routing included). Messages are idempotent (upserts), so a retried
 * message is harmless. Without a queue binding, objects are ingested inline in the request.
 *
 * Exports: `POST /v1/indexes/:name/export` streams every stored document into gzipped NDJSON objects in R2
 * (`exports/<index>/<timestamp>/shard-<n>-<part>.ndjson.gz`), usable as backups or as ingestion input.
 *
 * @module
 */
import { gzip, readNdjson, type BlobStore, type Doc } from '@edge-search/core';
import type { OpenedIndex } from './open.js';

export interface IngestMessage {
  index: string;
  key: string;
}

export interface QueueLike {
  sendBatch(messages: Array<{ body: IngestMessage }>): Promise<unknown>;
}

/** Lists ingestable objects under a prefix (or the given keys). */
export async function listObjects(bucket: BlobStore, o: { prefix?: string; keys?: string[] }): Promise<string[]> {
  if (o.keys?.length) return o.keys;
  if (!bucket.list) throw new Error('bucket cannot list');
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix: o.prefix ?? '', cursor });
    for (const obj of page.objects) if (/\.ndjson(\.gz)?$/.test(obj.key)) keys.push(obj.key);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return keys.sort();
}

/** Enqueues one message per object (100 per sendBatch call, the Queues limit). */
export async function enqueue(queue: QueueLike, index: string, keys: string[]): Promise<number> {
  for (let i = 0; i < keys.length; i += 100)
    await queue.sendBatch(keys.slice(i, i + 100).map((key) => ({ body: { index, key } })));
  return keys.length;
}

/** Streams one NDJSON object into an index, `batch` documents per upsert. */
export async function ingestObject(
  bucket: BlobStore,
  key: string,
  ix: OpenedIndex,
  batch = 2000,
): Promise<{ docs: number; rowsWritten: number }> {
  const obj = await bucket.get(key);
  if (!obj) throw new Error(`object ${key} not found`);
  let body: ReadableStream<Uint8Array> =
    obj.body ?? (new Blob([await obj.arrayBuffer()]).stream() as ReadableStream<Uint8Array>);
  if (key.endsWith('.gz'))
    body = body.pipeThrough(new DecompressionStream('gzip') as unknown as TransformStream<Uint8Array, Uint8Array>);
  let buf: Doc[] = [];
  let docs = 0;
  let rowsWritten = 0;
  const flush = async () => {
    if (!buf.length) return;
    const r = await ix.index.upsert(buf);
    docs += r.count;
    rowsWritten += r.rowsWritten ?? 0;
    buf = [];
  };
  for await (const d of readNdjson<Doc>(body)) {
    buf.push(d);
    if (buf.length >= batch) await flush();
  }
  await flush();
  return { docs, rowsWritten };
}

/** R2 multipart upload slice (an R2Bucket has it). */
interface MultipartBucket extends BlobStore {
  createMultipartUpload(
    key: string,
    o?: object,
  ): Promise<{
    uploadPart(n: number, data: Uint8Array): Promise<{ partNumber: number; etag: string }>;
    complete(parts: Array<{ partNumber: number; etag: string }>): Promise<unknown>;
  }>;
}

/**
 * Exports every document as gzipped NDJSON into R2, one object per ~`docsPerObject` documents and shard.
 * Returns the written keys.
 */
export async function exportIndex(
  bucket: BlobStore,
  ix: OpenedIndex,
  o: { prefix?: string; docsPerObject?: number } = {},
): Promise<{ keys: string[]; docs: number }> {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const prefix = o.prefix ?? `exports/${ix.name}/${stamp}`;
  const per = o.docsPerObject ?? 100_000;
  const keys: string[] = [];
  let docs = 0;
  let shard = -1;
  let part = 0;
  let lines: string[] = [];
  let count = 0;
  const write = async () => {
    if (!lines.length) return;
    const key = `${prefix}/shard-${String(shard).padStart(3, '0')}-${String(part).padStart(5, '0')}.ndjson.gz`;
    await putLarge(bucket, key, await gzip(lines.join('')));
    keys.push(key);
    lines = [];
    count = 0;
    part++;
  };
  for await (const page of ix.exportPages()) {
    if (page.shard !== shard) {
      await write();
      shard = page.shard;
      part = 0;
    }
    for (const d of page.docs) {
      lines.push(JSON.stringify(d) + '\n');
      count++;
      docs++;
    }
    if (count >= per) await write();
  }
  await write();
  await bucket.put(
    `${prefix}/manifest.json`,
    JSON.stringify({ index: ix.name, docs, keys, at: new Date().toISOString(), schema: ix.config.schema }),
    {
      httpMetadata: { contentType: 'application/json' },
    },
  );
  return { keys, docs };
}

const PART = 8 * 1024 * 1024;

/** Puts an object, using a multipart upload above 8 MB when the bucket supports it. */
async function putLarge(bucket: BlobStore, key: string, data: Uint8Array): Promise<void> {
  const meta = { httpMetadata: { contentType: 'application/x-ndjson', contentEncoding: 'gzip' } };
  const mp = (bucket as MultipartBucket).createMultipartUpload;
  if (data.byteLength <= PART || !mp) {
    await bucket.put(key, data, meta);
    return;
  }
  const up = await (bucket as MultipartBucket).createMultipartUpload(key, meta);
  const parts = [];
  for (let off = 0, n = 1; off < data.byteLength; off += PART, n++)
    parts.push(await up.uploadPart(n, data.subarray(off, off + PART)));
  await up.complete(parts);
}
