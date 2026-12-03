/**
 * gzip and NDJSON helpers on web streams (Workers, Node ≥ 18, browsers).
 *
 * A Worker isolate has 128 MB for everything it holds, so anything that can grow with the data goes through the
 * streaming helpers here: {@link gzipStream} / {@link gunzipStream}, {@link readLines} / {@link readNdjson} (parse as
 * bytes arrive) and {@link ndjsonStream} (serialize as the consumer pulls). The buffered helpers ({@link gzip},
 * {@link gunzip}, {@link gunzipText}) hold the input, the output and the stream's internal copies at once: use them
 * only for small, bounded data (a pointer object, a manifest, a test fixture).
 *
 * @module
 */

/** A `TransformStream` that gzips bytes. */
export function gzipStream(): TransformStream<Uint8Array, Uint8Array> {
  return new CompressionStream('gzip') as unknown as TransformStream<Uint8Array, Uint8Array>;
}

/** A `TransformStream` that gunzips bytes. */
export function gunzipStream(): TransformStream<Uint8Array, Uint8Array> {
  return new DecompressionStream('gzip') as unknown as TransformStream<Uint8Array, Uint8Array>;
}

/** Buffered gzip, for small bounded data only (see the module docs). */
export async function gzip(data: string | Uint8Array): Promise<Uint8Array> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const s = new Blob([bytes as BlobPart]).stream().pipeThrough(gzipStream());
  return new Uint8Array(await new Response(s).arrayBuffer());
}

/** Buffered gunzip, for small bounded data only (see the module docs). */
export async function gunzip(data: ArrayBuffer | Uint8Array): Promise<Uint8Array> {
  const s = new Blob([data as BlobPart]).stream().pipeThrough(gunzipStream());
  return new Uint8Array(await new Response(s).arrayBuffer());
}

/** Buffered gunzip to text, for small bounded data only (see the module docs). */
export async function gunzipText(data: ArrayBuffer | Uint8Array): Promise<string> {
  return new TextDecoder().decode(await gunzip(data));
}

/** Longest line {@link readLines} accepts by default (characters): 16 Mi. */
export const DEFAULT_MAX_LINE = 16 * 1024 * 1024;

export interface LineOptions {
  /** Throw when a single line grows past this many characters (default {@link DEFAULT_MAX_LINE}). */
  maxLineLength?: number;
}

/**
 * Splits a UTF-8 byte stream into lines (without the `\n`; a trailing `\r` is dropped), holding at most one line plus
 * one chunk in memory. Throws when a line exceeds `maxLineLength`, so a newline-free body can't grow without bound.
 */
export async function* readLines(stream: ReadableStream<Uint8Array>, o: LineOptions = {}): AsyncGenerator<string> {
  const max = o.maxLineLength ?? DEFAULT_MAX_LINE;
  const reader = stream
    .pipeThrough(new TextDecoderStream() as unknown as TransformStream<Uint8Array, string>)
    .getReader();
  let pending: string[] = [];
  let pendingLen = 0;
  let line = 0;
  const strip = (s: string) => (s.endsWith('\r') ? s.slice(0, -1) : s);
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      let start = 0;
      for (let nl = value.indexOf('\n'); nl >= 0; nl = value.indexOf('\n', start)) {
        const piece = value.slice(start, nl);
        line++;
        if (pendingLen + piece.length > max) throw new Error(`line ${line} is longer than ${max} characters`);
        yield strip(pending.length ? pending.join('') + piece : piece);
        pending = [];
        pendingLen = 0;
        start = nl + 1;
      }
      if (start < value.length) {
        const rest = value.slice(start);
        pendingLen += rest.length;
        if (pendingLen > max) throw new Error(`line ${line + 1} is longer than ${max} characters`);
        pending.push(rest);
      }
    }
    if (pendingLen) yield strip(pending.join(''));
  } finally {
    reader.releaseLock();
  }
}

/**
 * Splits a byte stream of newline-delimited JSON into parsed records, without holding the whole stream in memory.
 * Blank lines are skipped. Throws on a malformed line (with its line number).
 */
export async function* readNdjson<T = unknown>(
  stream: ReadableStream<Uint8Array>,
  o: LineOptions = {},
): AsyncGenerator<T> {
  let line = 0;
  for await (const raw of readLines(stream, o)) {
    line++;
    if (raw.trim()) yield parseLine<T>(raw, line);
  }
}

function parseLine<T>(raw: string, line: number): T {
  try {
    return JSON.parse(raw) as T;
  } catch (e) {
    throw new Error(`NDJSON line ${line}: ${(e as Error).message}`, { cause: e });
  }
}

/**
 * Serializes records lazily as NDJSON bytes: the iterator is advanced only when the consumer pulls, so at most about
 * `chunkChars` characters of output exist at a time (plus whatever the consumer buffers). Strings are written as-is
 * (they must already be one JSON line, without the newline).
 */
export function ndjsonStream(
  records: AsyncIterable<unknown> | Iterable<unknown>,
  o: { chunkChars?: number } = {},
): ReadableStream<Uint8Array> {
  const target = o.chunkChars ?? 64 * 1024;
  const enc = new TextEncoder();
  const it =
    Symbol.asyncIterator in (records as object)
      ? (records as AsyncIterable<unknown>)[Symbol.asyncIterator]()
      : (records as Iterable<unknown>)[Symbol.iterator]();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const parts: string[] = [];
        let n = 0;
        while (n < target) {
          const r = await it.next();
          if (r.done) {
            if (parts.length) controller.enqueue(enc.encode(parts.join('')));
            controller.close();
            return;
          }
          const s = (typeof r.value === 'string' ? r.value : JSON.stringify(r.value)) + '\n';
          parts.push(s);
          n += s.length;
        }
        controller.enqueue(enc.encode(parts.join('')));
      },
      async cancel(reason) {
        await it.return?.(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

/** A byte stream of the given chunks (bounded data, e.g. tests and small fallbacks). */
export function bytesStream(data: ArrayBuffer | Uint8Array | string): ReadableStream<Uint8Array> {
  return new Blob([data as BlobPart]).stream() as ReadableStream<Uint8Array>;
}

/**
 * Reads a whole byte stream, failing with `onTooLarge()` as soon as more than `maxBytes` arrive (the rest is not
 * read). For bodies that must be held anyway (a JSON request) but must stay bounded.
 */
export async function readBounded(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  onTooLarge: (maxBytes: number) => Error = (m) => new Error(`stream longer than ${m} bytes`),
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > maxBytes) {
      await reader.cancel().catch(() => {});
      throw onTooLarge(maxBytes);
    }
    chunks.push(value);
  }
  return concat(chunks, n);
}

/** A stream that passes bytes through and errors with `onTooLarge()` once more than `maxBytes` went by. */
export function limitBytes(
  maxBytes: number,
  onTooLarge: (maxBytes: number) => Error,
): TransformStream<Uint8Array, Uint8Array> {
  let n = 0;
  return new TransformStream({
    transform(chunk, controller) {
      n += chunk.byteLength;
      if (n > maxBytes) controller.error(onTooLarge(maxBytes));
      else controller.enqueue(chunk);
    },
  });
}

/** Concatenates chunks into one array (`total` = their summed length, when known). */
export function concat(chunks: readonly Uint8Array[], total?: number): Uint8Array {
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(total ?? chunks.reduce((a, c) => a + c.byteLength, 0));
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}
