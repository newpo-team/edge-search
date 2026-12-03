/**
 * A video clip library: users search their own footage by what is said (transcript), what is shown (caption) and
 * tags — "find the moment where…" — with hybrid search: keyword (D1 FTS5) + vectors (Vectorize, Workers AI
 * embeddings), fused per query. Optional second space for frame embeddings you compute elsewhere.
 *
 *   POST /clips                       NDJSON clips (streamed, upserted in batches)        (admin)
 *   POST /frames                      NDJSON {"id", "values"} frame vectors (FRAMES bound) (admin)
 *   GET  /search?q=…&video=…&shot=…&maxDuration=…&tags=a,b&mode=hybrid|keyword|vector   (x-user-id)
 *
 * Clips already in D1 before hybrid search was added: `ix.backfill(keywordIndex.export(200))` streams them through
 * the embedder (or use the search Worker's resumable `POST /v1/indexes/:name/vectors/backfill`).
 *
 * In a real app the user id comes from the session, never from the client. The /bench routes (only with BENCH_KEY
 * set) generate synthetic clips inside the Worker and time searches; see docs/hybrid.md.
 */
import { readNdjson, type SearchRequest } from '@edge-search/core';
import {
  HybridIndex,
  workersAiEmbedder,
  type AiLike,
  type HybridSearchRequest,
  type VectorSpace,
  type VectorStore,
} from '@edge-search/hybrid';
import { d1Driver, SqliteIndex, type D1Like } from '@edge-search/sqlite';
import { clipMetadata, clipSchema, generateClips, judgedSet, type Clip } from './clips.js';

interface Env {
  DB: D1Like;
  AI: AiLike;
  /** Vectorize index for text embeddings (dimensions of EMBED_MODEL, cosine). */
  CLIPS_TEXT: VectorStore;
  /** Optional Vectorize index for frame embeddings computed elsewhere (FRAME_DIMS, cosine). */
  FRAMES?: VectorStore;
  EMBED_MODEL?: string;
  FRAME_DIMS?: string;
  ADMIN_KEY?: string;
  BENCH_KEY?: string;
}

let clips: HybridIndex<Clip> | undefined; // one per isolate

function index(env: Env): HybridIndex<Clip> {
  if (clips) return clips;
  const spaces: VectorSpace<Clip>[] = [
    {
      name: 'text',
      store: env.CLIPS_TEXT,
      embedder: workersAiEmbedder(env.AI, { model: env.EMBED_MODEL }),
      embed: ['caption', 'transcript', 'tags'],
    },
  ];
  if (env.FRAMES)
    spaces.push({
      name: 'frames',
      store: env.FRAMES,
      vectorField: 'frameVector',
      dimensions: Number(env.FRAME_DIMS ?? 768),
    });
  clips = new HybridIndex<Clip>({
    keyword: new SqliteIndex<Clip>({ driver: d1Driver(env.DB), name: 'clips', schema: clipSchema }),
    spaces,
    tenant: { field: 'ownerId' }, // every search is scoped to one user
    metadata: { ...clipMetadata }, // videoId, shotType, duration filter inside the vector query
  });
  return clips;
}

const json = (v: unknown, status = 200) =>
  new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });

/** Streams NDJSON from a request body into `write`, `batch` lines at a time (never buffers the whole body). */
async function streamLines<T>(
  body: ReadableStream<Uint8Array> | null,
  batch: number,
  write: (items: T[]) => Promise<unknown>,
) {
  if (!body) return 0;
  let buf: T[] = [];
  let n = 0;
  for await (const item of readNdjson<T>(body)) {
    buf.push(item);
    if (buf.length >= batch) {
      await write(buf);
      n += buf.length;
      buf = [];
    }
  }
  if (buf.length) await write(buf);
  return n + buf.length;
}

/** The search a clip library runs: always scoped to the signed-in user. */
export function clipSearch(userId: string, p: URLSearchParams): HybridSearchRequest {
  const filters: SearchRequest['filters'] = { ownerId: userId };
  if (p.get('video')) filters.videoId = p.get('video')!;
  if (p.get('shot')) filters.shotType = p.get('shot')!;
  if (p.get('maxDuration')) filters.duration = { lte: Number(p.get('maxDuration')) };
  if (p.get('tags')) filters.tags = p.get('tags')!.split(',');
  const mode = p.get('mode') as 'hybrid' | 'keyword' | 'vector' | null;
  return {
    q: p.get('q') ?? '',
    filters,
    facets: ['tags', 'shotType', 'videoId'],
    highlight: { fields: ['transcript', 'caption'] },
    limit: Number(p.get('limit') ?? 20),
    cursor: p.get('cursor') ?? undefined,
    prefix: p.get('typing') === '1', // search-as-you-type vs submitted
    hybrid: mode ? { mode } : undefined,
  };
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const ix = index(env);
    const key = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '');
    const isAdmin = !!env.ADMIN_KEY && key === env.ADMIN_KEY;
    try {
      if (url.pathname === '/search' && req.method === 'GET') {
        const user = req.headers.get('x-user-id'); // from your session in a real app
        if (!user) return json({ error: 'sign in' }, 401);
        return json(await ix.search(clipSearch(user, url.searchParams)));
      }
      if (url.pathname.startsWith('/bench/')) {
        if (!env.BENCH_KEY || key !== env.BENCH_KEY) return json({ error: 'forbidden' }, 403);
        return bench(url, req, ix);
      }
      if (!isAdmin) return json({ error: 'forbidden' }, 403);
      if (url.pathname === '/clips' && req.method === 'POST')
        return json({ upserted: await streamLines<Clip>(req.body, 200, (b) => ix.upsert(b)) });
      if (url.pathname === '/frames' && req.method === 'POST')
        return json({
          written: await streamLines<{ id: string; values: number[] }>(req.body, 500, (b) =>
            ix.setVectors('frames', b),
          ),
        });
      return json({ error: 'not found' }, 404);
    } catch (e) {
      const code = (e as { code?: string }).code;
      return json({ error: code ?? 'internal', message: String((e as Error).message ?? e) }, code ? 400 : 500);
    }
  },
};

/** Benchmark routes: synthetic data generated in the Worker (no upload), searches timed inside the Worker. */
async function bench(url: URL, req: Request, ix: HybridIndex<Clip>): Promise<Response> {
  const p = url.searchParams;
  if (url.pathname === '/bench/load') {
    const start = Number(p.get('start') ?? 0);
    const count = Math.min(2000, Number(p.get('count') ?? 500));
    const t0 = Date.now();
    let batch: Clip[] = [];
    const out = { docs: 0, rowsWritten: 0, embedded: 0, mutationIds: [] as string[] };
    const flush = async () => {
      const r = await ix.upsert(batch);
      out.docs += r.count;
      out.rowsWritten += r.rowsWritten ?? 0;
      out.embedded += r.vectors.text?.embedded ?? 0;
      out.mutationIds.push(...(r.vectors.text?.mutationIds ?? []));
      batch = [];
    };
    for (const c of generateClips({ start, count, owners: Number(p.get('owners') ?? 40), seed: 7 })) {
      batch.push(c);
      if (batch.length >= 500) await flush();
    }
    if (batch.length) await flush();
    return json({ ...out, ms: Date.now() - t0 });
  }
  if (url.pathname === '/bench/judged') {
    const r = await ix.upsert(judgedSet().clips);
    return json({ docs: r.count, mutationIds: r.vectors.text?.mutationIds });
  }
  if (url.pathname === '/bench/search') {
    const body = (await req.json()) as HybridSearchRequest;
    const t0 = performance.now();
    const r = await ix.search(body);
    const ms = performance.now() - t0; // Workers clocks advance on I/O, which is what a search waits on
    return json({ ids: r.hits.map((h) => h.id), total: r.total, meta: r.meta, serverMs: ms, took: r.took });
  }
  if (url.pathname === '/bench/status') return json({ docs: await ix.count(), vectors: await ix.vectorStatus() });
  return json({ error: 'not found' }, 404);
}
