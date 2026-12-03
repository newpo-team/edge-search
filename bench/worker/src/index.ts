/**
 * Benchmark Worker. Generates the synthetic job corpus inside the Worker (no upload), writes it to 1, 2 or 4 D1 shards
 * and answers searches with server-side timing and D1 row counters. The same code runs locally (`wrangler dev`, local
 * D1 in workerd) and on Cloudflare.
 *
 *   POST /load?layout=4&start=0&count=20000     → { count, rowsWritten, rowsRead, ms }
 *   POST /search?layout=4  {SearchRequest}       → SearchResponse + { server: { ms } }
 *   POST /remove?layout=4&start=0&count=1000     → { count, rowsWritten, rowsRead, ms }
 *   POST /maintain?layout=4                      → refreshTerms + refreshStats per shard
 *   GET  /stats?layout=4                         → per-shard stats (docs, bytes)
 */
import type { Doc, SearchIndex } from '@edge-search/core';
import { ShardedIndex } from '@edge-search/sharded';
import { d1Driver, SqliteIndex, type D1Like } from '@edge-search/sqlite';
import { jobGeoSchema, jobs, jobSchema } from '../../generator/jobs.ts';

type Env = Record<string, unknown> & { BENCH_KEY?: string };

const LAYOUTS: Record<string, string[]> = {
  '1': ['L1_0'],
  '2': ['L2_0', 'L2_1'],
  '4': ['L4_0', 'L4_1', 'L4_2', 'L4_3'],
  // One shard of a split, queried alone: on Cloudflare shards run in parallel, so a sharded query takes about as long
  // as its slowest shard (local wrangler dev runs every D1 database on one thread, hiding that parallelism).
  '2s': ['L2_0'],
  '4s': ['L4_0'],
};

let rankWindow = 0;
/** `geo=1`: documents carry a lat/lng point and the schema declares it (shards built with `build.ts --geo`). */
let geo = false;
let overrides: Record<string, number> = {};

function shards(env: Env, layout: string): SqliteIndex[] {
  const names = LAYOUTS[layout];
  if (!names) throw new Error(`unknown layout ${layout}`);
  return names.map((b) => {
    const db = env[b] as D1Like | undefined;
    if (!db) throw new Error(`binding ${b} missing`);
    return new SqliteIndex({
      driver: d1Driver(db),
      name: 'jobs',
      schema: geo ? jobGeoSchema : jobSchema,
      window: 1000,
      rankWindow,
      ...overrides,
    });
  });
}

const cache = new Map<string, { ix: SearchIndex<Doc>; parts: SqliteIndex[] }>();

/** One index object per layout and isolate (as the real search Worker keeps them). */
function index(env: Env, layout: string): { ix: SearchIndex<Doc>; parts: SqliteIndex[] } {
  const key = `${layout}:${rankWindow}:${geo}:${JSON.stringify(overrides)}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const parts = shards(env, layout);
  const ix =
    parts.length === 1
      ? parts[0]!
      : new ShardedIndex({ name: 'jobs', schema: geo ? jobGeoSchema : jobSchema, shards: parts });
  const v = { ix: ix as SearchIndex<Doc>, parts };
  cache.set(key, v);
  return v;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (env.BENCH_KEY && req.headers.get('authorization') !== `Bearer ${env.BENCH_KEY}`)
      return new Response('unauthorized', { status: 401 });
    const layout = url.searchParams.get('layout') ?? '1';
    rankWindow = Number(url.searchParams.get('rankWindow') ?? 0);
    geo = url.searchParams.get('geo') === '1';
    overrides = JSON.parse(url.searchParams.get('opts') ?? '{}') as Record<string, number>;
    const t0 = Date.now();
    try {
      if (url.pathname === '/load' && req.method === 'POST') {
        const start = Number(url.searchParams.get('start') ?? 0);
        const count = Math.min(50_000, Number(url.searchParams.get('count') ?? 1000));
        const seed = Number(url.searchParams.get('seed') ?? 1);
        const { ix } = index(env, layout);
        const r = await ix.upsert(jobs({ seed, start, count, geo }) as Iterable<Doc>);
        return Response.json({ ...r, ms: Date.now() - t0 });
      }
      if (url.pathname === '/remove' && req.method === 'POST') {
        const start = Number(url.searchParams.get('start') ?? 0);
        const count = Math.min(50_000, Number(url.searchParams.get('count') ?? 1000));
        const seed = Number(url.searchParams.get('seed') ?? 1);
        const { ix } = index(env, layout);
        const r = await ix.remove(Array.from({ length: count }, (_, i) => `j${seed}-${start + i}`));
        return Response.json({ ...r, ms: Date.now() - t0 });
      }
      if (url.pathname === '/search' && req.method === 'POST') {
        const { ix } = index(env, layout);
        const r = await ix.search(await req.json());
        return Response.json({ ...r, server: { ms: Date.now() - t0 } });
      }
      if (url.pathname === '/maintain' && req.method === 'POST') {
        const out = [];
        for (const p of shards(env, layout))
          out.push({ terms: await p.refreshTerms(), facets: await p.refreshStats() });
        return Response.json({ shards: out, ms: Date.now() - t0 });
      }
      if (url.pathname === '/sql' && req.method === 'POST' && !env.BENCH_KEY) {
        // local only: one raw statement on the layout's first shard, with D1's counters (query-plan experiments)
        const { sql, params } = (await req.json()) as { sql: string; params?: unknown[] };
        const db = env[LAYOUTS[layout]![0]!] as D1Like;
        const t = Date.now();
        const [r] = await db.batch([db.prepare(sql).bind(...(params ?? []))]);
        return Response.json({
          ms: Date.now() - t,
          rowsRead: r?.meta?.rows_read,
          rows: (r?.results ?? []).slice(0, 5),
          n: r?.results?.length,
        });
      }
      if (url.pathname === '/stats') {
        const out = [];
        for (const p of shards(env, layout)) out.push(await p.stats());
        return Response.json({ shards: out });
      }
      return new Response('not found', { status: 404 });
    } catch (e) {
      return Response.json({ error: String((e as Error).stack ?? e) }, { status: 500 });
    }
  },
};
