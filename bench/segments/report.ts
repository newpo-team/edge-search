/**
 * Markdown tables from bench/results/segments/*.json (run.ts + cpu.ts output).
 *
 *   npx tsx bench/segments/report.ts 10m-s10x1m 10m-s1x10m …
 *
 * $ per million queries at list prices beyond the included allowances (checked 2026-12-03): Workers request $0.30/M,
 * CPU $0.02 per million CPU-ms, R2 Class B $0.36 per million reads (one per ranged GET).
 */
import { readFileSync } from 'node:fs';

type W = { ms: number; client: number; gets: number; bytes: number; peakPages: number; peakDecoded: number };
type Row = { kind: string; cold: W; warm: W[] };
type Cpu = { kind: string; mode: string; cpuP50ms: number; cpuP90ms: number };
const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? 0;
};
const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
const usd = (gets: number, cpuMs: number) => 0.3 + 0.02 * cpuMs + 0.36 * gets;

for (const label of process.argv.slice(2)) {
  const r = JSON.parse(readFileSync(new URL(`../results/segments/${label}.json`, import.meta.url), 'utf8')) as {
    index: string;
    opts: unknown;
    rows: Row[];
    cpu?: Cpu[];
  };
  console.log(`\n**${label}** (${r.index}, options ${JSON.stringify(r.opts)})\n`);
  console.log(
    '| Class | cold p50 / p95 ms¹ | warm p50 / p95 ms² | CPU p50 ms cold / warm³ | R2 GETs cold (avg) | MB read cold (avg) | peak MB⁴ | $ / 1M queries cold / warm⁵ |',
  );
  console.log('| --- | --- | --- | --- | --- | --- | --- | --- |');
  const kinds = [...new Set(r.rows.map((x) => x.kind))];
  for (const k of [...kinds, 'all']) {
    const rs = k === 'all' ? r.rows : r.rows.filter((x) => x.kind === k);
    const cold = rs.map((x) => x.cold.ms);
    const warm = rs.flatMap((x) => x.warm.map((w) => w.client));
    const gets = avg(rs.map((x) => x.cold.gets));
    const wgets = avg(rs.flatMap((x) => x.warm.map((w) => w.gets)));
    const mb = avg(rs.map((x) => x.cold.bytes)) / 1e6;
    const peak = Math.max(...rs.flatMap((x) => [x.cold, ...x.warm].map((w) => w.peakPages + w.peakDecoded))) / 1048576;
    const cpu = (mode: string) => {
      const c = (r.cpu ?? []).filter((x) => x.mode === mode && (k === 'all' || x.kind === k));
      return c.length ? avg(c.map((x) => x.cpuP50ms)) : NaN;
    };
    const cc = cpu('cold');
    const cw = cpu('warm');
    console.log(
      `| ${k === 'all' ? '**all**' : k} | ${pct(cold, 50).toFixed(0)} / ${pct(cold, 95).toFixed(0)} | ${pct(warm, 50).toFixed(0)} / ${pct(warm, 95).toFixed(0)} | ${cc.toFixed(0)} / ${cw.toFixed(0)} | ${gets.toFixed(0)} | ${mb.toFixed(1)} | ${peak.toFixed(1)} | $${usd(gets, cc).toFixed(0)} / $${usd(wgets, cw).toFixed(0)} |`,
    );
  }
}
