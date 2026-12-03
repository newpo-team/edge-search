/**
 * Worker side of the HTTP store protocol: lets an offline builder (`es-segments … --target https://…`) read and write
 * segment objects through a Worker's R2 binding, without R2 S3 credentials. Mount it behind your own auth.
 *
 * ```
 * GET  {base}/o/<key>?offset=&length=   ranged read            GET {base}/o/<key>?small=<max>   whole small object
 * PUT  {base}/o/<key>[?if=<etag>|none]  put (412 on conflict)  GET {base}/list?prefix=          JSON listing
 * POST {base}/delete  ["key", …]                               POST {base}/mpu/<key>            → {uploadId}
 * PUT  {base}/mpu/<key>?id=&part=n      → {partNumber, etag}   POST {base}/mpu/<key>?id=&done   body: parts JSON
 * ```
 *
 * @module
 */
import { SearchError } from '@edge-search/core';
import { r2Store, type R2Like } from './store.js';

/** The multipart surface the handler needs beyond {@link R2Like}. */
export interface R2Multipart extends R2Like {
  resumeMultipartUpload(
    key: string,
    uploadId: string,
  ): {
    uploadPart(
      n: number,
      value: ArrayBuffer | ArrayBufferView | ReadableStream,
    ): Promise<{ partNumber: number; etag: string }>;
    complete(parts: Array<{ partNumber: number; etag: string }>): Promise<unknown>;
    abort(): Promise<void>;
  };
}

/**
 * Handles one store request. `path` is the part of the URL after the mount point (`/o/<key>`, `/list`, …); `allow`
 * restricts keys (e.g. to an index prefix). Returns null for unknown routes.
 */
export async function handleStoreRequest(
  req: Request,
  path: string,
  bucket: R2Multipart,
  allow: (key: string) => boolean = () => true,
): Promise<Response | null> {
  const url = new URL(req.url);
  const store = r2Store(bucket);
  const keyOf = (p: string) => {
    const k = decodeURIComponent(p);
    if (!allow(k) || k.includes('..')) throw new SearchError('invalid_request', `key ${k} not allowed`);
    return k;
  };
  try {
    if (path.startsWith('/o/')) {
      const key = keyOf(path.slice(3));
      if (req.method === 'GET') {
        const small = url.searchParams.get('small');
        if (small !== null) {
          const o = await store.getSmall(key, Number(small));
          if (!o) return new Response('not found', { status: 404 });
          return new Response(o.bytes as BodyInit, { headers: { etag: o.etag } });
        }
        const offset = Number(url.searchParams.get('offset') ?? 0);
        const length = Number(url.searchParams.get('length') ?? 0);
        return new Response((await store.read(key, offset, length)) as BodyInit);
      }
      if (req.method === 'PUT') {
        const body = new Uint8Array(await req.arrayBuffer());
        const cond = url.searchParams.get('if');
        if (cond !== null) {
          const ok = await store.putIf(key, body, cond === 'none' ? null : cond);
          return new Response(ok ? 'ok' : 'conflict', { status: ok ? 200 : 412 });
        }
        await store.put(key, body);
        return new Response('ok');
      }
    }
    if (path === '/list' && req.method === 'GET') {
      const prefix = url.searchParams.get('prefix') ?? '';
      if (!allow(prefix)) throw new SearchError('invalid_request', 'prefix not allowed');
      const out = [];
      for await (const x of store.list(prefix)) out.push(x);
      return Response.json(out);
    }
    if (path === '/delete' && req.method === 'POST') {
      const keys = ((await req.json()) as string[]).map((k) => keyOf(encodeURIComponent(k)));
      await store.delete(keys);
      return Response.json({ deleted: keys.length });
    }
    if (path.startsWith('/mpu/')) {
      const key = keyOf(path.slice(5));
      const id = url.searchParams.get('id');
      if (req.method === 'POST' && !id) {
        const m = (await bucket.createMultipartUpload(key)) as unknown as { uploadId: string };
        return Response.json({ uploadId: m.uploadId });
      }
      if (!id) return null;
      const mpu = bucket.resumeMultipartUpload(key, id);
      if (req.method === 'PUT') {
        const n = Number(url.searchParams.get('part'));
        return Response.json(await mpu.uploadPart(n, new Uint8Array(await req.arrayBuffer())));
      }
      if (req.method === 'POST' && url.searchParams.has('done')) {
        await mpu.complete((await req.json()) as Array<{ partNumber: number; etag: string }>);
        return Response.json({ ok: true });
      }
      if (req.method === 'DELETE') {
        await mpu.abort();
        return Response.json({ ok: true });
      }
    }
    return null;
  } catch (e) {
    const code = e instanceof SearchError ? e.code : 'backend_error';
    return Response.json(
      { error: { code, message: String((e as Error).message) } },
      {
        status: code === 'invalid_request' ? 400 : code === 'too_large' ? 413 : 502,
      },
    );
  }
}
