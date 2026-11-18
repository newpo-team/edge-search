/** Replaces the generated section of docs/benchmarks.md with the output of report.ts. */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const doc = new URL('../docs/benchmarks.md', import.meta.url);
const report = execFileSync('npx', ['tsx', new URL('./report.ts', import.meta.url).pathname], { encoding: 'utf8' });
const s = readFileSync(doc, 'utf8');
const start = '<!-- RESULTS -->';
const end = '<!-- /RESULTS -->';
const i = s.indexOf(start);
const j = s.indexOf(end);
const next =
  i < 0
    ? `${s}\n${start}\n${report}\n${end}\n`
    : `${s.slice(0, i)}${start}\n\n${report}\n${end}${j < 0 ? '\n' : s.slice(j + end.length)}`;
writeFileSync(doc, next);
console.log('docs/benchmarks.md updated');
