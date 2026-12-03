/**
 * Streaming reads and writes of large objects in a {@link BlobStore} (R2), with bounded memory.
 *
 * R2's `put()` only accepts a stream of known length, and a gzip or NDJSON stream has none, so
 * {@link putStream} buffers at most one part (default 8 MiB): output that fits in one part becomes a single `put`;
 * anything larger becomes a multipart upload of equal-size parts (R2 requires every part but the last to have the same
 * size, at least 5 MiB). Stores without `createMultipartUpload` (test fakes) fall back to buffering the object.
 *
 * @module
 */
import { bytesStream, concat, gunzipStream, gzipStream, type LineOptions, readNdjson } from './compress.js';
import type { BlobMultipartUpload, BlobPutOptions, BlobStore } from './types.js';

/** Smallest part R2 accepts (all parts but the last). */
export const MIN_PART_SIZE = 5 * 1024 * 1024;
/** Default part size of {@link putStream}: 8 MiB. */
export const DEFAULT_PART_SIZE = 8 * 1024 * 1024;

export interface PutStreamOptions extends BlobPutOptions {
  /** Multipart part size in bytes (≥ 5 MiB; default 8 MiB). Also the most {@link putStream} holds at once. */
  partSize?: number;
}

export interface PutStreamResult {
  /** Bytes written. */
  bytes: number;
  /** Multipart parts uploaded (0: a single `put`). */
  parts: number;
}

/** Writes a byte stream of unknown length to `key`, holding at most one part in memory (see the module docs). */
export async function putStream(
  store: BlobStore,
  key: string,
  stream: ReadableStream<Uint8Array>,
  o: PutStreamOptions = {},
): Promise<PutStreamResult> {
  const partSize = o.partSize ?? DEFAULT_PART_SIZE;
  const meta: BlobPutOptions = {};
  if (o.httpMetadata) meta.httpMetadata = o.httpMetadata;
  if (o.customMetadata) meta.customMetadata = o.customMetadata;
  const multipart = typeof store.createMultipartUpload === 'function';
  const reader = stream.getReader();
  let chunks: Uint8Array[] = [];
  let held = 0;
  let bytes = 0;
  let upload = null as BlobMultipartUpload | null;
  const parts: Array<{ partNumber: number; etag: string }> = [];
  const send = async (data: Uint8Array) => {
    upload ??= await store.createMultipartUpload!(key, meta);
    parts.push(await upload.uploadPart(parts.length + 1, data));
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value.byteLength) continue;
      chunks.push(value);
      held += value.byteLength;
      bytes += value.byteLength;
      // Cut exactly `partSize` bytes per part (R2: equal-size parts), keep the remainder.
      while (multipart && held >= partSize) {
        const all = concat(chunks, held);
        await send(all.subarray(0, partSize));
        const rest = all.slice(partSize);
        chunks = rest.byteLength ? [rest] : [];
        held = rest.byteLength;
      }
    }
    if (!upload) {
      await store.put(key, concat(chunks, held), meta);
      return { bytes, parts: 0 };
    }
    if (held) await send(concat(chunks, held));
    chunks = [];
    await upload.complete(parts);
    return { bytes, parts: parts.length };
  } catch (e) {
    await reader.cancel(e).catch(() => {});
    await upload?.abort?.().catch(() => {});
    throw e;
  }
}

/**
 * Writes text incrementally into one object: `write()` as data is produced, `close()` to finish. With `gzip` the
 * bytes are compressed on the way. Memory: one ~64 KB text batch plus one part (see {@link putStream}).
 */
export class BlobWriter {
  private readonly writer: WritableStreamDefaultWriter<Uint8Array>;
  private readonly done: Promise<PutStreamResult>;
  private failure: unknown = null;
  private pending: string[] = [];
  private pendingLen = 0;
  private readonly enc = new TextEncoder();

  constructor(
    store: BlobStore,
    readonly key: string,
    o: PutStreamOptions & { gzip?: boolean } = {},
  ) {
    const t = o.gzip ? gzipStream() : new TransformStream<Uint8Array, Uint8Array>();
    this.writer = t.writable.getWriter();
    this.done = putStream(store, key, t.readable, o);
    this.done.catch((e: unknown) => {
      this.failure = e ?? new Error('upload failed');
      this.writer.abort(e).catch(() => {});
    });
  }

  /** Appends text (batched into ~64 KB writes; waits when the upload is behind). */
  async write(text: string): Promise<void> {
    this.pending.push(text);
    this.pendingLen += text.length;
    if (this.pendingLen >= 64 * 1024) await this.flush();
  }

  /** Finishes the object. Returns its size and part count. */
  async close(): Promise<PutStreamResult> {
    await this.flush();
    if (!this.failure) await this.writer.close().catch(() => {});
    return this.done;
  }

  /** Abandons the object (a started multipart upload is aborted). */
  async abort(reason?: unknown): Promise<void> {
    await this.writer.abort(reason).catch(() => {});
    await this.done.catch(() => {});
  }

  private async flush(): Promise<void> {
    if (this.failure) throw this.failure;
    if (!this.pendingLen) return;
    const bytes = this.enc.encode(this.pending.join(''));
    this.pending = [];
    this.pendingLen = 0;
    await Promise.race([this.writer.ready.then(() => this.writer.write(bytes)), this.done.then(() => {})]).catch(
      (e: unknown) => {
        throw this.failure ?? e;
      },
    );
    if (this.failure) throw this.failure;
  }
}

/**
 * The body of a stored object as a byte stream, gunzipped when `gzip` is set. R2 objects always have `body`; the
 * `arrayBuffer()` fallback only serves stores without streams (test fakes) and buffers the object.
 */
export async function blobStream(
  obj: { arrayBuffer(): Promise<ArrayBuffer>; body?: ReadableStream },
  o: { gzip?: boolean } = {},
): Promise<ReadableStream<Uint8Array>> {
  const raw = (obj.body as ReadableStream<Uint8Array> | undefined) ?? bytesStream(await obj.arrayBuffer());
  return o.gzip ? raw.pipeThrough(gunzipStream()) : raw;
}

/** Streams the NDJSON records of one object (`.gz` keys are gunzipped); empty when the key doesn't exist. */
export async function* readNdjsonObject<T = unknown>(
  store: BlobStore,
  key: string,
  o: LineOptions & { gzip?: boolean } = {},
): AsyncGenerator<T> {
  const obj = await store.get(key);
  if (!obj) return;
  yield* readNdjson<T>(await blobStream(obj, { gzip: o.gzip ?? key.endsWith('.gz') }), o);
}
