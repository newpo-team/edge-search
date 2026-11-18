/**
 * gzip helpers on the web-standard CompressionStream (Workers, Node ≥ 18, browsers).
 *
 * @module
 */
export async function gzip(data: string | Uint8Array): Promise<Uint8Array> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const s = new Blob([bytes as BlobPart]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

export async function gunzip(data: ArrayBuffer | Uint8Array): Promise<Uint8Array> {
  const s = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

export async function gunzipText(data: ArrayBuffer | Uint8Array): Promise<string> {
  return new TextDecoder().decode(await gunzip(data));
}

/**
 * Splits a byte stream of newline-delimited JSON into parsed records, without holding the whole stream in memory.
 * Blank lines are skipped. Throws on a malformed line (with its line number).
 */
export async function* readNdjson<T = unknown>(stream: ReadableStream<Uint8Array>): AsyncGenerator<T> {
  const reader = stream
    .pipeThrough(new TextDecoderStream() as unknown as TransformStream<Uint8Array, string>)
    .getReader();
  let buf = '';
  let line = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (value) buf += value;
    if (buf.includes('\n')) {
      const parts = buf.split('\n');
      buf = parts.pop() ?? '';
      for (const raw of parts) {
        line++;
        if (raw.trim()) yield parseLine<T>(raw, line);
      }
    }
    if (done) break;
  }
  if (buf.trim()) yield parseLine<T>(buf, line + 1);
}

function parseLine<T>(raw: string, line: number): T {
  try {
    return JSON.parse(raw) as T;
  } catch (e) {
    throw new Error(`NDJSON line ${line}: ${(e as Error).message}`, { cause: e });
  }
}
