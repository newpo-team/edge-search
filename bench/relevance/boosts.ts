/**
 * Relevance checks for ranking boosts and geo filters.
 *
 * 1. Safety: mild default boosts must not hurt the main judged set (corpus.ts), whose judgments ignore dates.
 * 2. Intent: a set where the searcher wants fresh postings from employers that sponsor visas. Postings with the same
 *    title differ only in posting day and `sponsor_score` (0–3), so plain BM25 cannot tell them apart; judgments:
 *    3 = title match, posted within 7 days and sponsor_score ≥ 2; 2 = title match and one of the two; 1 = title match.
 * 3. Geo: `near` must return exactly the relevant postings inside the radius (precision and recall 1.0).
 */
import { DatabaseSync } from 'node:sqlite';
import { distanceKm, type Doc, type RankingOptions, type SearchIndex, type SearchSchema } from '@edge-search/core';
import { MemoryIndex } from '@edge-search/memory';
import { ShardedIndex } from '@edge-search/sharded';
import { SqliteIndex } from '@edge-search/sqlite';
import { nodeDriver } from '@edge-search/sqlite/node';
import { jobSchema } from '../generator/jobs.ts';
import { corpus, judgments } from './corpus.ts';
import { ndcg } from './metrics.ts';

export const TODAY = 2030;
export const boosts: RankingOptions = {
  recency: { field: 'posted_day', origin: TODAY, scale: 14, weight: 0.3 },
  numeric: [{ field: 'sponsor_score', factor: 0.15, max: 0.45 }],
};

const schema: SearchSchema = {
  ...jobSchema,
  sortable: [...jobSchema.sortable, 'sponsor_score'],
  geo: { lat: 'lat', lng: 'lng' },
};

const CITIES: Record<string, [number, number]> = {
  Houston: [29.76, -95.37],
  Dallas: [32.78, -96.8],
  Austin: [30.27, -97.74],
  Boston: [42.36, -71.06],
};

/** Intent corpus: 3 roles × 8 near-identical postings + distractors, deterministic. */
export function intentCorpus(): Doc[] {
  const out: Doc[] = [];
  const roles = ['Registered Nurse', 'Software Engineer', 'Data Analyst'];
  const cities = Object.keys(CITIES);
  let n = 0;
  for (const role of roles)
    for (let i = 0; i < 8; i++) {
      const city = cities[i % cities.length]!;
      const [lat, lng] = CITIES[city]!;
      out.push({
        id: `i${n++}`,
        title: role,
        company: `Employer ${i}`,
        skills: [],
        description: `${role} position in ${city}. Competitive pay and benefits.`,
        state: 'TX',
        posted_day: TODAY - [1, 3, 30, 60, 2, 90, 5, 45][i]!,
        sponsor_score: [3, 0, 3, 0, 2, 1, 0, 2][i]!,
        lat: lat + (i % 3) * 0.05,
        lng: lng - (i % 2) * 0.05,
      });
    }
  out.push({
    id: 'x1',
    title: 'Nurse Recruiter',
    company: 'Staffing Co',
    skills: [],
    description: 'Recruit registered nurses.',
    state: 'TX',
    posted_day: TODAY,
    sponsor_score: 3,
    lat: 29.76,
    lng: -95.37,
  });
  out.push({
    id: 'x2',
    title: 'Engineering Manager',
    company: 'Acme',
    skills: [],
    description: 'Manage software engineers.',
    state: 'TX',
    posted_day: TODAY,
    sponsor_score: 3,
    lat: 29.8,
    lng: -95.4,
  });
  return out;
}

function intentJudgments(docs: Doc[]): Array<{ q: string; rel: Record<string, number> }> {
  return ['registered nurse', 'software engineer', 'data analyst'].map((q) => {
    const rel: Record<string, number> = {};
    for (const d of docs) {
      if (String(d.title).toLowerCase() !== q) continue;
      const fresh = TODAY - Number(d.posted_day) <= 7;
      const sponsor = Number(d.sponsor_score) >= 2;
      rel[String(d.id)] = fresh && sponsor ? 3 : fresh || sponsor ? 2 : 1;
    }
    return { q, rel };
  });
}

async function backends(docs: Doc[]): Promise<Array<[string, SearchIndex<Doc>]>> {
  const sqlite = () => new SqliteIndex<Doc>({ driver: nodeDriver(new DatabaseSync(':memory:')), name: 'j', schema });
  const one = sqlite();
  await one.upsert(docs);
  const sharded = new ShardedIndex<Doc>({ name: 'j', schema, shards: [sqlite(), sqlite(), sqlite()] });
  await sharded.upsert(docs);
  return [
    ['memory', new MemoryIndex<Doc>('j', schema, '1', docs)],
    ['sqlite', one],
    ['sharded 3×sqlite', sharded],
  ];
}

const avg = (xs: number[]) => Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 1000) / 1000;

export interface BoostReport {
  backend: string;
  /** Main judged set (dates ignored by the judges): plain vs with mild boosts. */
  mainPlain: number;
  mainBoosted: number;
  /** Intent set: plain vs boosted NDCG@10. */
  intentPlain: number;
  intentBoosted: number;
  /** Geo: precision / recall of `near` results vs the true in-radius set. */
  geoPrecision: number;
  geoRecall: number;
}

export async function evaluateBoosts(): Promise<BoostReport[]> {
  // The main corpus has no dates / sponsor scores: give every posting deterministic ones (judges ignored them).
  const main = corpus.map((d, i) => ({ ...d, posted_day: TODAY - ((i * 17) % 60), sponsor_score: i % 4 }) as Doc);
  const intent = intentCorpus();
  const ij = intentJudgments(intent);
  const out: BoostReport[] = [];
  const mainB = await backends(main);
  const intentB = await backends(intent);
  for (let k = 0; k < mainB.length; k++) {
    const [name, mix] = mainB[k]!;
    const [, iix] = intentB[k]!;
    const run = async (
      ix: SearchIndex<Doc>,
      js: Array<{ q: string; rel: Record<string, number> }>,
      boost: RankingOptions | false,
    ) => {
      const scores: number[] = [];
      for (const jd of js)
        scores.push(
          ndcg(
            (await ix.search({ q: jd.q, limit: 10, fields: [], boost })).hits.map((h) => h.id),
            jd.rel,
          ),
        );
      return avg(scores);
    };
    // Geo: nurses within 60 km of Houston.
    const near = { lat: 29.76, lng: -95.37, radiusKm: 60 };
    const truth = new Set(
      intent
        .filter(
          (d) =>
            /nurse/i.test(String(d.title) + String(d.description)) &&
            distanceKm(near, Number(d.lat), Number(d.lng)) <= near.radiusKm,
        )
        .map((d) => String(d.id)),
    );
    const got = (await iix.search({ q: 'nurse', near, limit: 100, fields: [] })).hits.map((h) => h.id);
    const tp = got.filter((id) => truth.has(id)).length;
    out.push({
      backend: name,
      mainPlain: await run(mix, judgments, false),
      mainBoosted: await run(mix, judgments, boosts),
      intentPlain: await run(iix, ij, false),
      intentBoosted: await run(iix, ij, boosts),
      geoPrecision: got.length ? tp / got.length : 0,
      geoRecall: truth.size ? tp / truth.size : 0,
    });
  }
  return out;
}
