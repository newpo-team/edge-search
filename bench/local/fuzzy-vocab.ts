// Memory backend typo candidates: the previous linear scan (bounded edit distance per vocabulary term, same first
// letter, then a first-letter pass) vs fuzzyTerms (implicit-trie walk of the sorted vocabulary).
//   tsx bench/local/fuzzy-vocab.ts [sizes=10000,50000,100000,500000] [queries=400]
import { boundedDistance, FIRST_LETTER_MIN_LENGTH, fuzzyTerms, typoBudget } from '@edge-search/core';
import { syntheticWords, typoQueries } from './words.ts';

const sizes = (process.argv[2] ?? '10000,50000,100000,500000').split(',').map(Number);
const QUERIES = Number(process.argv[3] ?? 400);

/** The memory backend's candidate search before fuzzyTerms (first-letter pass: four two-letter patterns). */
function linear(vocab: readonly string[], term: string): string[] {
  const budget = typoBudget(term.length);
  const out: string[] = [];
  for (const v of vocab) {
    if (Math.abs(v.length - term.length) > budget || v[0] !== term[0]) continue;
    if (boundedDistance(term, v, budget) <= budget) out.push(v);
  }
  if (!out.length && term.length >= FIRST_LETTER_MIN_LENGTH) {
    const [t0, t1] = term;
    for (const v of vocab) {
      if (Math.abs(v.length - term.length) > budget || v[0] === t0) continue;
      if (!(v[1] === t1 || v[1] === t0 || v[0] === t1)) continue;
      if (boundedDistance(term, v, budget) <= budget) out.push(v);
    }
  }
  return out;
}

/** fuzzyTerms with the memory backend's policy: a different first letter only when strictly closer. */
function trie(vocab: readonly string[], term: string): string[] {
  const found = fuzzyTerms(vocab, term, typoBudget(term.length));
  let same = Infinity;
  for (const [v, d] of found) if (v[0] === term[0]) same = Math.min(same, d);
  return found
    .filter(([v, d]) => v[0] === term[0] || (term.length >= FIRST_LETTER_MIN_LENGTH && d < same))
    .map(([v]) => v);
}

console.log('| terms | method | avg ms | p95 ms | correct word among candidates |\n|---|---|---|---|---|');
for (const n of sizes) {
  const vocab = syntheticWords(n).sort();
  const queries = typoQueries(vocab, QUERIES);
  for (const [name, find] of [
    ['linear scan (before)', linear],
    ['fuzzyTerms', trie],
  ] as const) {
    const ms: number[] = [];
    let found = 0;
    for (const { q, want } of queries) {
      const t = performance.now();
      const c = find(vocab, q);
      ms.push(performance.now() - t);
      if (c.includes(want)) found++;
    }
    ms.sort((a, b) => a - b);
    const avg = ms.reduce((a, b) => a + b, 0) / ms.length;
    console.log(
      `| ${n} | ${name} | ${avg.toFixed(2)} | ${ms[Math.floor(ms.length * 0.95)]!.toFixed(2)} | ${((found / queries.length) * 100).toFixed(1)}% |`,
    );
  }
}
