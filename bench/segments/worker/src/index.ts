/**
 * Benchmark Worker for the segments backend.
 *
 *   ANY  /store/…            HTTP store protocol over the R2 binding (offline builds upload through it)
 *   POST /search?mode=cold|warm   {index, req}  → one search with timings, R2 reads and memory counters
 *
 * `cold`: fresh index object, no isolate page cache, no Cache API (every page from R2).
 * `warm`: isolate page LRU (32 MiB) + Cache API, index object reused per isolate.
 * Auth: `Authorization: Bearer <BENCH_TOKEN>` (secret).
 */
import {
  handleStoreRequest,
  r2Store,
  SegmentsIndex,
  SharedPageCache,
  type CacheLike,
  type R2Multipart,
} from '@edge-search/segments';
import type { Doc, SearchRequest } from '@edge-search/core';
import { jobSchema } from '../../../generator/jobs.js';

interface Env {
  BUCKET: R2Multipart;
  BENCH_TOKEN: string;
}

const shared = new SharedPageCache(32 << 20);
const warm = new Map<string, SegmentsIndex<Doc>>();

export default {
  async fetch(req: Request, env: Env, ctx: { waitUntil(p: Promise<unknown>): void }): Promise<Response> {
    const url = new URL(req.url);
    if (!env.BENCH_TOKEN || req.headers.get('authorization') !== `Bearer ${env.BENCH_TOKEN}`)
      return new Response('unauthorized', { status: 401 });
    if (url.pathname.startsWith('/store/')) {
      const r = await handleStoreRequest(req, url.pathname.slice('/store'.length), env.BUCKET);
      return r ?? new Response('not found', { status: 404 });
    }
    if (url.pathname === '/ping') {
      // Raw R2 latency: sequential ranged GETs of one object.
      const key = url.searchParams.get('key')!;
      const size = Number(url.searchParams.get('size') ?? 4096);
      const out: number[] = [];
      for (let i = 0; i < 8; i++) {
        const t = performance.now();
        const o = await env.BUCKET.get(key, { range: { offset: i * size, length: size } });
        await o!.arrayBuffer();
        out.push(Math.round(performance.now() - t));
      }
      const t = performance.now();
      await Promise.all(
        Array.from({ length: 8 }, async (_, i) =>
          (await env.BUCKET.get(key, { range: { offset: i * size, length: size } }))!.arrayBuffer(),
        ),
      );
      return Response.json({
        sequential: out,
        parallel8: Math.round(performance.now() - t),
        colo: (req as unknown as { cf?: { colo?: string } }).cf?.colo,
      });
    }
    if (url.pathname === '/search' && req.method === 'POST') {
      const {
        index,
        req: sreq,
        opts,
      } = (await req.json()) as {
        index: string;
        req: SearchRequest;
        opts?: { rankWindow?: number; pageSize?: number; countLimit?: number };
      };
      const mode = url.searchParams.get('mode') ?? 'warm';
      const key = `${index}|${JSON.stringify(opts ?? {})}`;
      const make = (cached: boolean) =>
        new SegmentsIndex<Doc>({
          store: r2Store(env.BUCKET),
          name: index,
          schema: jobSchema as never,
          manifestTtlMs: 60_000,
          rankWindow: opts?.rankWindow,
          countLimit: opts?.countLimit,
          pages: cached
            ? {
                pageSize: opts?.pageSize,
                shared,
                cache: (caches as unknown as { default: CacheLike }).default,
                namespace: index,
                waitUntil: (p) => ctx.waitUntil(p),
              }
            : { pageSize: opts?.pageSize },
        });
      let ix = mode === 'warm' ? warm.get(key) : undefined;
      if (!ix) {
        ix = make(mode === 'warm');
        await ix.manifest();
        if (mode === 'warm') warm.set(key, ix);
      }
      const t0 = performance.now();
      try {
        const r = await ix.search(sreq);
        const ms = performance.now() - t0;
        const s = ix.lastStats!;
        return Response.json({
          ms,
          gets: s.gets,
          bytes: s.bytes,
          cacheHits: s.cacheHits,
          sharedHits: s.sharedHits,
          peakPages: s.peakHeld,
          peakDecoded: s.peakDecoded,
          total: r.total,
          totalExact: r.totalExact,
          hits: r.hits.length,
          top: r.hits.slice(0, 3).map((h) => h.id),
          meta: r.meta,
        });
      } catch (e) {
        return Response.json({ error: String((e as Error).stack ?? e) }, { status: 500 });
      }
    }
    return new Response('not found', { status: 404 });
  },
};
