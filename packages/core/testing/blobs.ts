/**
 * Test stand-ins for R2: a Map-backed {@link BlobStore} with R2-style multipart uploads that records part sizes.
 *
 * @module
 */
import { bytesStream, concat, type BlobStore } from '../src/index.js';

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
