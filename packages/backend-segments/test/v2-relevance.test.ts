/**
 * Relevance benchmark regression gate for Format v2 (`SegmentsV2Index`).
 *
 * Verifies `SegmentsV2Index` meets the repo's relevance quality gates:
 * 1. Main hand-judged set: `NDCG@10 >= 0.91`, `MRR >= 0.80` (single compacted segment and multi-segment).
 * 2. First-letter typos: `NDCG@10 >= 0.85`.
 * 3. Boosts + exact geo: mild boosts improve intent NDCG@10, cost <= 0.05 on date-agnostic main set,
 *    and `near` geo filter achieves exact precision = 1.0 & recall = 1.0.
 */
import { describe, expect, it } from 'vitest';
import { distanceKm, type Doc, type RankingOptions, type SearchSchema } from '@edge-search/core';
import { memoryStoreV2, SegmentsV2Index } from '../src/index.js';
import { jobSchema } from '../../../bench/generator/jobs.ts';
import { boosts, intentCorpus, TODAY } from '../../../bench/relevance/boosts.ts';
import { corpus, firstLetterJudgments, judgments } from '../../../bench/relevance/corpus.ts';
import { evaluate } from '../../../bench/relevance/evaluate.ts';
import { ndcg } from '../../../bench/relevance/metrics.ts';

const boostSchema: SearchSchema = {
  ...jobSchema,
  sortable: [...jobSchema.sortable, 'sponsor_score'],
  geo: { lat: 'lat', lng: 'lng' },
};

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

const avg = (xs: number[]): number => Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 1000) / 1000;

async function buildV2(
  docs: readonly Doc[],
  schema: SearchSchema = jobSchema,
  opts: { multiSegment?: boolean; primarySort?: readonly { field: string; dir: 'asc' | 'desc' }[] } = {},
): Promise<SegmentsV2Index<Doc>> {
  const ix = new SegmentsV2Index<Doc>({
    store: memoryStoreV2(),
    name: 'jobs-v2',
    schema,
    manifestTtlMs: 0,
    ...(opts.primarySort !== undefined ? { primarySort: opts.primarySort } : {}),
  });
  if (opts.multiSegment) {
    const mid = Math.floor(docs.length / 2);
    await ix.upsert(docs.slice(0, mid));
    await ix.upsert(docs.slice(mid));
  } else {
    await ix.upsert(docs);
  }
  return ix;
}

describe('SegmentsV2Index relevance gates', () => {
  it('main hand-judged set: NDCG@10 >= 0.91 and MRR >= 0.80 (single segment)', async () => {
    const ix = await buildV2(corpus as Doc[]);
    const r = await evaluate('segments-v2', ix);
    expect(r.ndcg10).toBeGreaterThanOrEqual(0.91);
    expect(r.mrr).toBeGreaterThanOrEqual(0.8);
  });

  it('main hand-judged set: NDCG@10 >= 0.91 and MRR >= 0.80 (multi-segment)', async () => {
    const ix = await buildV2(corpus as Doc[], jobSchema, { multiSegment: true });
    const r = await evaluate('segments-v2 (multi)', ix);
    expect(r.ndcg10).toBeGreaterThanOrEqual(0.91);
    expect(r.mrr).toBeGreaterThanOrEqual(0.8);
  });

  it('first-letter typos: NDCG@10 >= 0.85', async () => {
    const ix = await buildV2(corpus as Doc[]);
    const r = await evaluate('segments-v2 (typos)', ix, firstLetterJudgments);
    expect(r.ndcg10).toBeGreaterThanOrEqual(0.85);
  });

  it('boosts improve intent NDCG@10, stay safe on main set, and geo filter is exact (P=1, R=1)', async () => {
    const mainDocs = corpus.map((d, i) => ({ ...d, posted_day: TODAY - ((i * 17) % 60), sponsor_score: i % 4 }) as Doc);
    const intentDocs = intentCorpus();
    const ij = intentJudgments(intentDocs);

    const mix = await buildV2(mainDocs, boostSchema);
    // Stamp-ordered segment (unbiased tie-breaking, like v1/memory/sqlite) isolates boost lift on tied BM25 scores.
    const iixStamp = await buildV2(intentDocs, boostSchema, { primarySort: [] });
    // Default primarySort (`posted_day DESC`) segment also preserves boosted NDCG and applies sponsor_score boosts.
    const iixDefault = await buildV2(intentDocs, boostSchema);

    const runNdcg = async (
      ix: SegmentsV2Index<Doc>,
      js: Array<{ q: string; rel: Record<string, number> }>,
      boost: RankingOptions | false,
    ): Promise<number> => {
      const scores: number[] = [];
      for (const jd of js) {
        const res = await ix.search({ q: jd.q, limit: 10, fields: [], boost });
        scores.push(
          ndcg(
            res.hits.map((h) => h.id),
            jd.rel,
          ),
        );
      }
      return avg(scores);
    };

    const mainPlain = await runNdcg(mix, judgments, false);
    const mainBoosted = await runNdcg(mix, judgments, boosts);
    const intentPlain = await runNdcg(iixStamp, ij, false);
    const intentBoosted = await runNdcg(iixStamp, ij, boosts);
    const intentDefaultBoosted = await runNdcg(iixDefault, ij, boosts);

    expect(intentBoosted).toBeGreaterThan(intentPlain);
    expect(intentDefaultBoosted).toBeGreaterThanOrEqual(0.92);
    expect(mainBoosted).toBeGreaterThanOrEqual(mainPlain - 0.05);

    // Verify numeric boost actively lifts higher-sponsor posting (`i2`, sponsor=3) above `i1` (sponsor=0) on tied BM25.
    const nurseBoosted = (
      await iixDefault.search({ q: 'registered nurse', limit: 10, fields: [], boost: boosts })
    ).hits.map((h) => h.id);
    expect(nurseBoosted.indexOf('i2')).toBeLessThan(nurseBoosted.indexOf('i1'));

    // Exact geo check: nurses within 60 km of Houston
    const near = { lat: 29.76, lng: -95.37, radiusKm: 60 };
    const truth = new Set(
      intentDocs
        .filter(
          (d) =>
            /nurse/i.test(String(d.title) + String(d.description)) &&
            distanceKm(near, Number(d.lat), Number(d.lng)) <= near.radiusKm,
        )
        .map((d) => String(d.id)),
    );
    const got = (await iixDefault.search({ q: 'nurse', near, limit: 100, fields: [] })).hits.map((h) => h.id);
    const tp = got.filter((id) => truth.has(id)).length;
    const geoPrecision = got.length ? tp / got.length : 0;
    const geoRecall = truth.size ? tp / truth.size : 0;

    expect(geoPrecision).toBe(1);
    expect(geoRecall).toBe(1);
  });
});
