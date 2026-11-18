// Relevance regression guard: NDCG@10 on the hand-judged set must not drop below the recorded baseline (- 0.02).
import { describe, expect, it } from 'vitest';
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
