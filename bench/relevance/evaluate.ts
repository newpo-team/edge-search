/** Runs the judged queries against memory, sqlite and sharded backends and reports NDCG@10, P@5, MRR. */
import { DatabaseSync } from 'node:sqlite';
import type { Doc, SearchIndex } from '@edge-search/core';
import { MemoryIndex } from '@edge-search/memory';
import { ShardedIndex } from '@edge-search/sharded';
import { SqliteIndex } from '@edge-search/sqlite';
import { nodeDriver } from '@edge-search/sqlite/node';
import { jobSchema } from '../generator/jobs.ts';
import { corpus, judgments } from './corpus.ts';
import { mrr, ndcg, precision } from './metrics.ts';

export interface Report {
  backend: string;
  ndcg10: number;
  p5: number;
  mrr: number;
  perQuery: Array<{ q: string; note: string; ndcg10: number; top: string[] }>;
}

const sqlite = () =>
  new SqliteIndex<Doc>({ driver: nodeDriver(new DatabaseSync(':memory:')), name: 'jobs', schema: jobSchema });

export async function backends(): Promise<Array<[string, SearchIndex<Doc>]>> {
  const mem = new MemoryIndex<Doc>('jobs', jobSchema, '1', corpus as Doc[]);
  const one = sqlite();
  await one.upsert(corpus as Doc[]);
  const sharded = new ShardedIndex<Doc>({
    name: 'jobs',
    schema: jobSchema,
    shards: [sqlite(), sqlite(), sqlite(), sqlite()],
  });
  await sharded.upsert(corpus as Doc[]);
  return [
    ['memory', mem],
    ['sqlite', one],
    ['sharded 4×sqlite', sharded],
  ];
}

export async function evaluate(name: string, ix: SearchIndex<Doc>): Promise<Report> {
  const perQuery: Report['perQuery'] = [];
  let n = 0, p = 0, r = 0; // prettier-ignore
  for (const jd of judgments) {
    const ranked = (await ix.search({ q: jd.q, limit: 10, fields: [] })).hits.map((h) => h.id);
    const nd = ndcg(ranked, jd.rel);
    n += nd;
    p += precision(ranked, jd.rel);
    r += mrr(ranked, jd.rel);
    perQuery.push({ q: jd.q, note: jd.note, ndcg10: Math.round(nd * 1000) / 1000, top: ranked.slice(0, 5) });
  }
  const k = judgments.length;
  const f = (x: number) => Math.round((x / k) * 1000) / 1000;
  return { backend: name, ndcg10: f(n), p5: f(p), mrr: f(r), perQuery };
}
