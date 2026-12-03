import { describe, expect, it } from 'vitest';
import { key32, splitRange, trieTerms } from '../src/trie.js';

describe('numeric trie', () => {
  it('keys preserve order', () => {
    const xs = [-1e300, -5, -1.5, -0, 0, 1e-300, 0.5, 1, 2, 150000, 1e300];
    for (let i = 1; i < xs.length; i++) expect(key32(xs[i]!)).toBeGreaterThanOrEqual(key32(xs[i - 1]!));
  });
  it('a value is in a range iff one of its terms is covered (edges verified)', () => {
    const rnd = (s: number) => () => ((s = (s * 1103515245 + 12345) % 2 ** 31), s / 2 ** 31);
    const r = rnd(7);
    for (let t = 0; t < 200; t++) {
      const a = Math.round(r() * 300000);
      const b = a + Math.round(r() * 100000);
      const { terms, edges } = splitRange('f', key32(a), key32(b));
      const set = new Set(terms);
      expect(terms.length).toBeLessThan(250);
      for (let k = 0; k < 50; k++) {
        const v = Math.round(r() * 450000);
        const hit = trieTerms('f', v).some((x) => set.has(x));
        const edge = trieTerms('f', v).some((x) => edges.includes(x));
        const inside = v >= a && v <= b;
        if (inside) expect(hit).toBe(true);
        else if (hit) expect(edge).toBe(true); // false positives only via edge buckets
      }
    }
  });
});
