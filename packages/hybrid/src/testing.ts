/**
 * A deterministic embedder for tests and offline development: feature hashing of the analyzer's terms (and
 * character trigrams), L2-normalized. Documents sharing words get similar vectors; there is no semantics.
 *
 * @module
 */
import { createAnalyzer, hash53 } from '@edge-search/core';
import type { Embedder } from './types.js';

export function hashEmbedder(o: { dimensions?: number; model?: string; trigrams?: boolean } = {}): Embedder & {
  calls: number;
  texts: number;
} {
  const dims = o.dimensions ?? 64;
  const analyzer = createAnalyzer({});
  const e = {
    model: o.model ?? `hash-${dims}`,
    dimensions: dims,
    calls: 0,
    texts: 0,
    async embed(texts: readonly string[]): Promise<number[][]> {
      e.calls++;
      e.texts += texts.length;
      return texts.map((t) => {
        const v = new Array<number>(dims).fill(0);
        for (const term of analyzer.terms(t)) {
          v[hash53(term) % dims]! += 1;
          if (o.trigrams !== false)
            for (let i = 0; i + 3 <= term.length; i++) v[hash53('#' + term.slice(i, i + 3)) % dims]! += 0.3;
        }
        const n = Math.hypot(...v) || 1;
        return v.map((x) => x / n);
      });
    },
  };
  return e;
}
