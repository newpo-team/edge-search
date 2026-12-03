/**
 * `pnpm relevance:hybrid` — keyword vs vector vs hybrid on the judged video-clip set (examples/video-clips), with real
 * Workers AI embeddings and an exact in-memory vector store. Needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN
 * (Workers AI read) the first time; embeddings are cached in bench/.local/embeddings/. Writes
 * bench/results/relevance-hybrid.json.
 *
 *   pnpm relevance:hybrid                       # every model
 *   MODELS=@cf/baai/bge-base-en-v1.5 pnpm relevance:hybrid
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { MemoryIndex } from '@edge-search/memory';
import {
  clearQueryCache,
  HybridIndex,
  MemoryVectorStore,
  workersAiEmbedder,
  WORKERS_AI_MODELS,
  type AiLike,
  type HybridRequestOptions,
} from '@edge-search/hybrid';
import { clipSchema, judgedSet, JUDGED_OWNER, type Clip } from '../../examples/video-clips/src/clips.ts';
import { ndcg } from './metrics.ts';

const MODELS = (
  process.env.MODELS ??
  '@cf/baai/bge-small-en-v1.5,@cf/baai/bge-base-en-v1.5,@cf/baai/bge-large-en-v1.5,@cf/baai/bge-m3,@cf/qwen/qwen3-embedding-0.6b,@cf/google/embeddinggemma-2'
).split(',');
const CACHE = new URL('../.local/embeddings/', import.meta.url);

/** A Workers AI binding stand-in over the REST API, caching every text's vector on disk. */
async function restAi(model: string): Promise<AiLike & { save(): Promise<void>; fetched: number }> {
  const file = new URL(model.replace(/[^a-z0-9.-]+/gi, '_') + '.json', CACHE);
  const cache: Record<string, number[]> = JSON.parse(await readFile(file, 'utf8').catch(() => '{}'));
  const { CLOUDFLARE_ACCOUNT_ID: acct, CLOUDFLARE_API_TOKEN: token } = process.env;
  const ai = {
    fetched: 0,
    async run(m: string, input: Record<string, unknown>) {
      const key = WORKERS_AI_MODELS[m]?.input ?? 'text';
      const texts = input[key] as string[];
      const missing = [...new Set(texts.filter((t) => !cache[t]))];
      if (missing.length) {
        if (!acct || !token)
          throw new Error('set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (embeddings not cached)');
        const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${acct}/ai/run/${m}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ ...input, [key]: missing }),
        });
        const body = (await res.json()) as { success: boolean; result: { data: unknown[] }; errors: unknown };
        if (!body.success) throw new Error(`${m}: ${JSON.stringify(body.errors)}`);
        body.result.data.forEach(
          (v, i) => (cache[missing[i]!] = Array.isArray(v) ? v : (v as { embedding: number[] }).embedding),
        );
        ai.fetched += missing.length;
      }
      return { data: texts.map((t) => cache[t]) };
    },
    async save() {
      await mkdir(CACHE, { recursive: true });
      await writeFile(file, JSON.stringify(cache));
    },
  };
  return ai;
}

const { clips, queries } = judgedSet();
const VARIANTS: Array<{ name: string; hybrid: HybridRequestOptions | false }> = [
  { name: 'keyword', hybrid: false },
  { name: 'vector', hybrid: { mode: 'vector' } },
  { name: 'hybrid (default: fallback×0.25)', hybrid: {} },
  { name: 'hybrid fallback×1', hybrid: { fallbackWeight: 1 } },
  { name: 'hybrid kw×2', hybrid: { weights: { keyword: 2 } } },
  { name: 'hybrid fallback×0.5', hybrid: { fallbackWeight: 0.5 } },
  { name: 'hybrid fallback×0', hybrid: { fallbackWeight: 0 } },
  { name: 'hybrid fallback×0.25 text×1.5', hybrid: { fallbackWeight: 0.25, weights: { text: 1.5 } } },
];

const rows: Array<Record<string, unknown>> = [];
const perQuery: Record<string, Array<{ q: string; kind: string; ndcg10: number }>> = {};
for (const model of MODELS) {
  clearQueryCache();
  const ai = await restAi(model);
  const embedder = workersAiEmbedder(ai, { model, batchSize: 100 });
  const ix = new HybridIndex<Clip>({
    keyword: new MemoryIndex<Clip>('clips', clipSchema, '1'),
    spaces: [
      {
        name: 'text',
        store: new MemoryVectorStore({ dimensions: embedder.dimensions }),
        embedder,
        embed: ['caption', 'transcript', 'tags'],
      },
    ],
    tenant: { field: 'ownerId' },
  });
  await ix.upsert(clips);
  await ai.save();
  for (const v of VARIANTS) {
    const scores: Record<string, number[]> = { paraphrase: [], exact: [] };
    const pq: Array<{ q: string; kind: string; ndcg10: number }> = [];
    for (const j of queries) {
      const r = await ix.search({
        q: j.q,
        filters: { ownerId: JUDGED_OWNER },
        prefix: false,
        limit: 10,
        fields: [],
        hybrid: v.hybrid,
      });
      const s = ndcg(
        r.hits.map((h) => h.id),
        j.rel,
        10,
      );
      scores[j.kind]!.push(s);
      pq.push({ q: j.q, kind: j.kind, ndcg10: Math.round(s * 1000) / 1000 });
    }
    await ai.save();
    const mean = (a: number[]) => Math.round((a.reduce((x, y) => x + y, 0) / a.length) * 1000) / 1000;
    const all = [...scores.paraphrase!, ...scores.exact!];
    const row = {
      model: v.name === 'keyword' ? '—' : model,
      variant: v.name,
      paraphrase: mean(scores.paraphrase!),
      exact: mean(scores.exact!),
      all: mean(all),
    };
    if (v.name !== 'keyword' || !rows.some((r) => r.variant === 'keyword')) rows.push(row);
    // Per-query scores for the main variants only (keeps the results file small).
    if (v.name === 'vector' || v.name.startsWith('hybrid (default') || (v.name === 'keyword' && !perQuery.keyword))
      perQuery[v.name === 'keyword' ? 'keyword' : `${model} ${v.name}`] = pq;
  }
}

console.log(
  `judged set: ${clips.length} clips, ${queries.length} queries (${queries.filter((q) => q.kind === 'paraphrase').length} paraphrase, ${queries.filter((q) => q.kind === 'exact').length} exact)\n`,
);
console.log('| model | variant | NDCG@10 paraphrase | NDCG@10 exact | all |\n|---|---|---|---|---|');
for (const r of rows) console.log(`| ${r.model} | ${r.variant} | ${r.paraphrase} | ${r.exact} | ${r.all} |`);
await writeFile(
  new URL('../results/relevance-hybrid.json', import.meta.url),
  JSON.stringify({ clips: clips.length, queries: queries.length, rows, perQuery }, null, 2),
);
