/**
 * deflate-raw helpers for stored-document blocks, on the web-standard CompressionStream (Workers, Node ≥ 21).
 * Kept inside this package (core's gzip helpers are being reworked for streaming on another branch).
 *
 * @module
 */

export type Compressor = (data: Uint8Array) => Promise<Uint8Array> | Uint8Array;

async function pipe(data: Uint8Array, t: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  const s = new Blob([data as BlobPart]).stream().pipeThrough(t as unknown as TransformStream<Uint8Array, Uint8Array>);
  return new Uint8Array(await new Response(s).arrayBuffer());
}

export const deflateRaw: Compressor = (data) => pipe(data, new CompressionStream('deflate-raw'));
export const inflateRaw = (data: Uint8Array): Promise<Uint8Array> => pipe(data, new DecompressionStream('deflate-raw'));
