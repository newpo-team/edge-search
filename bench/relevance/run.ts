/**
 * `pnpm relevance` — prints the relevance table and writes bench/results/relevance.json.
 * `pnpm relevance --stemming=porter` — the same sets with the Porter stemmer (printed only).
 */
import { writeFile } from 'node:fs/promises';
import type { TextOptions } from '@edge-search/core';
import { evaluateBoosts } from './boosts.ts';
import { firstLetterJudgments } from './corpus.ts';
import { backends, evaluate } from './evaluate.ts';

const stemArg = process.argv.find((a) => a.startsWith('--stemming='))?.slice('--stemming='.length);
const text: TextOptions | undefined = stemArg === 'porter' ? { stemming: 'porter' } : undefined;
if (text) console.log(`analyzer: ${JSON.stringify(text)}\n`);
const reports = [];
for (const [name, ix] of await backends({ text })) reports.push(await evaluate(name, ix));
console.log('| backend | NDCG@10 | P@5 | MRR |\n|---|---|---|---|');
for (const r of reports) console.log(`| ${r.backend} | ${r.ndcg10} | ${r.p5} | ${r.mrr} |`);
console.log('\nweakest queries:');
for (const r of reports)
  for (const q of r.perQuery.filter((x) => x.ndcg10 < 0.8))
    console.log(`  ${r.backend.padEnd(18)} ${q.ndcg10}  ${q.q}  (${q.note}) → ${q.top.join(', ')}`);
const firstLetter = [];
for (const [name, ix] of await backends({ refreshTerms: true, text }))
  firstLetter.push(await evaluate(name, ix, firstLetterJudgments));
console.log('\nfirst-letter typos:\n| backend | NDCG@10 | P@5 | MRR |\n|---|---|---|---|');
for (const r of firstLetter) console.log(`| ${r.backend} | ${r.ndcg10} | ${r.p5} | ${r.mrr} |`);
for (const r of firstLetter)
  for (const q of r.perQuery.filter((x) => x.ndcg10 < 0.8))
    console.log(`  ${r.backend.padEnd(18)} ${q.ndcg10}  ${q.q}  (${q.note}) → ${q.top.join(', ')}`);
if (text) process.exit(0); // variant runs: no boosts table, no results file
const boostReports = await evaluateBoosts();
console.log(
  '\n| backend | main set NDCG@10 plain → boosted | intent set NDCG@10 plain → boosted | geo precision / recall |\n|---|---|---|---|',
);
for (const b of boostReports)
  console.log(
    `| ${b.backend} | ${b.mainPlain} → ${b.mainBoosted} | ${b.intentPlain} → ${b.intentBoosted} | ${b.geoPrecision} / ${b.geoRecall} |`,
  );
await writeFile(
  new URL('../results/relevance.json', import.meta.url),
  JSON.stringify({ reports, firstLetter, boosts: boostReports }, null, 2),
);
