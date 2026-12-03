// Relevance regression guard: NDCG@10 on the hand-judged set must not drop below the recorded baseline (- 0.02).
import { describe, expect, it } from 'vitest';
import { firstLetterJudgments } from '../relevance/corpus.ts';
import { backends, evaluate } from '../relevance/evaluate.ts';

const FLOOR: Record<string, number> = { memory: 0.9, sqlite: 0.91, 'sharded 4×sqlite': 0.91 };

describe('relevance (hand-judged set)', async () => {
  for (const [name, ix] of await backends())
    it(`${name}: NDCG@10 ≥ ${FLOOR[name]}`, async () => {
      const r = await evaluate(name, ix);
      expect(r.ndcg10).toBeGreaterThanOrEqual(FLOOR[name]!);
      expect(r.mrr).toBeGreaterThanOrEqual(0.8);
    });
});

describe('relevance with typos in the first letter', async () => {
  // Recorded: memory 0.890, sqlite 0.949, sharded 0.949 (before first-letter corrections: 0.43–0.47).
  for (const [name, ix] of await backends({ refreshTerms: true }))
    it(`${name}: NDCG@10 ≥ 0.85`, async () => {
      expect((await evaluate(name, ix, firstLetterJudgments)).ndcg10).toBeGreaterThanOrEqual(0.85);
    });
});

describe('relevance with boosts and geo', async () => {
  const { evaluateBoosts } = await import('../relevance/boosts.ts');
  for (const r of await evaluateBoosts())
    it(`${r.backend}: boosts help the intent set, cost ≤ 0.05 NDCG on date-agnostic judgments, geo is exact`, () => {
      expect(r.intentBoosted).toBeGreaterThan(r.intentPlain);
      expect(r.mainBoosted).toBeGreaterThanOrEqual(r.mainPlain - 0.05);
      expect(r.geoPrecision).toBe(1);
      expect(r.geoRecall).toBe(1);
    });
});
