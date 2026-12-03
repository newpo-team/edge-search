import { describe, expect, it } from 'vitest';
import { r2Store, type R2Like } from '../src/index.js';

describe('r2Store writer', () => {
  it('cuts multipart parts at exactly partSize (R2 rejects unequal non-trailing parts)', async () => {
    const parts: number[] = [];
    let put = 0;
    const bucket = {
      createMultipartUpload: async () => ({
        uploadPart: async (n: number, v: ArrayBufferView) => {
          parts.push(v.byteLength);
          return { partNumber: n, etag: `e${n}` };
        },
        complete: async () => undefined,
        abort: async () => undefined,
      }),
      put: async () => {
        put++;
        return {};
      },
    } as unknown as R2Like;
    const w = await r2Store(bucket, { partSize: 5 << 20 }).writer('k');
    for (let i = 0; i < 37; i++) await w.write(new Uint8Array(700_001));
    expect(await w.close()).toBe(37 * 700_001);
    expect(parts.slice(0, -1).every((p) => p === 5 << 20)).toBe(true);
    expect(parts.reduce((a, b) => a + b, 0)).toBe(37 * 700_001);
    const small = await r2Store(bucket).writer('s');
    await small.write(new Uint8Array(10));
    await small.close();
    expect(put).toBe(1);
  });
});
