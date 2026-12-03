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
 * Both directions stream: neither an ingested object nor an exported one is ever held whole in memory.
 *
 * @module
 */
import { BlobWriter, blobStream, readLines, type BlobStore, type Doc } from '@edge-search/core';
import type { OpenedIndex } from './open.js';
import type { BackfillOptions } from './vectors.js';
import type { MoveJobOptions } from './move.js';
import type { MoveOp } from '@edge-search/sqlite';

export interface IngestMessage {
  index: string;
  key: string;
}

/** A vector backfill step (hybrid indexes): the consumer processes one chunk and enqueues the next cursor. */
export interface BackfillMessage {
  index: string;
  backfill: BackfillOptions;
}

/** A shard-move job step: the consumer runs one chunk and enqueues the rest (see move.ts). */
export interface MoveMessage {
  index: string;
  move: MoveJobOptions & { op: MoveOp };
}

export type QueueMessage = IngestMessage | BackfillMessage | MoveMessage;

export interface QueueLike {
  sendBatch(messages: Array<{ body: QueueMessage }>): Promise<unknown>;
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

/**
 * Streams one NDJSON object into an index: the body is gunzipped and split into lines as bytes arrive, and documents
 * are upserted in batches of `batch` documents or ~`batchBytes` characters of JSON, whichever comes first — so memory
 * is one batch, whatever the object's size.
 */
export async function ingestObject(
  bucket: BlobStore,
  key: string,
  ix: OpenedIndex,
  batch = 2000,
  batchBytes = 4 * 1024 * 1024,
): Promise<{ docs: number; rowsWritten: number }> {
  const obj = await bucket.get(key);
  if (!obj) throw new Error(`object ${key} not found`);
  const body = await blobStream(obj, { gzip: key.endsWith('.gz') });
  let buf: Doc[] = [];
  let bytes = 0;
  let docs = 0;
  let rowsWritten = 0;
  const flush = async () => {
    if (!buf.length) return;
    const r = await ix.index.upsert(buf);
    docs += r.count;
    rowsWritten += r.rowsWritten ?? 0;
    buf = [];
    bytes = 0;
  };
  let line = 0;
  for await (const raw of readLines(body)) {
    line++;
    if (!raw.trim()) continue;
    try {
      buf.push(JSON.parse(raw) as Doc);
    } catch (e) {
      throw new Error(`${key}: NDJSON line ${line}: ${(e as Error).message}`, { cause: e });
    }
    bytes += raw.length;
    if (buf.length >= batch || bytes >= batchBytes) await flush();
  }
  await flush();
  return { docs, rowsWritten };
}

/**
 * Exports every document as gzipped NDJSON into R2, one object per `docsPerObject` documents and shard. Each object
 * is serialized, gzipped and uploaded as the documents stream in (multipart, one part in memory at a time). Returns
 * the written keys.
 */
export async function exportIndex(
  bucket: BlobStore,
  ix: OpenedIndex,
  o: { prefix?: string; docsPerObject?: number; partSize?: number } = {},
): Promise<{ keys: string[]; docs: number }> {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const prefix = o.prefix ?? `exports/${ix.name}/${stamp}`;
  const per = o.docsPerObject ?? 100_000;
  const keys: string[] = [];
  let docs = 0;
  let shard = -1;
  let part = 0;
  let count = 0;
  let out: BlobWriter | null = null;
  const finish = async () => {
    if (!out) return;
    await out.close();
    keys.push(out.key);
    out = null;
    count = 0;
    part++;
  };
  try {
    for await (const page of ix.exportPages()) {
      if (page.shard !== shard) {
        await finish();
        shard = page.shard;
        part = 0;
      }
      for (const d of page.docs) {
        out ??= new BlobWriter(
          bucket,
          `${prefix}/shard-${String(shard).padStart(3, '0')}-${String(part).padStart(5, '0')}.ndjson.gz`,
          {
            gzip: true,
            partSize: o.partSize,
            httpMetadata: { contentType: 'application/x-ndjson', contentEncoding: 'gzip' },
          },
        );
        await out.write(JSON.stringify(d) + '\n');
        docs++;
        if (++count >= per) await finish();
      }
    }
    await finish();
  } catch (e) {
    await (out as BlobWriter | null)?.abort(e);
    throw e;
  }
  await bucket.put(
    `${prefix}/manifest.json`,
    JSON.stringify({ index: ix.name, docs, keys, at: new Date().toISOString(), schema: ix.config.schema }),
    {
      httpMetadata: { contentType: 'application/json' },
    },
  );
  return { keys, docs };
}
