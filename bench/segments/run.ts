/**
 * Runs the 66-query suite against the bench Worker: each query once cold (no isolate cache, no Cache API: every page
 * from R2) and warm (1 warm-up + 5 runs with the isolate LRU + Cache API). Server time is measured inside the Worker.
 *
 *   ES_BENCH_URL=https://<bench worker> ES_STORE_TOKEN=… npx tsx bench/segments/run.ts <index> [label] [opts JSON]
 *
 * Writes bench/results/segments/<label>.json and prints per-class tables.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { suite, type BenchQuery } from '../queries.js';

const [index, label = index, optsJson = '{}'] = process.argv.slice(2);
if (!index) throw new Error('usage: run.ts <index> [label] [opts]');
const url = process.env.ES_BENCH_URL!;
const token = process.env.ES_STORE_TOKEN!;
const opts = JSON.parse(optsJson) as Record<string, unknown>;

type R = {
  ms: number;
  gets: number;
  bytes: number;
  cacheHits: number;
  sharedHits: number;
  peakPages: number;
  peakDecoded: number;
  total: number;
  totalExact: boolean;
  hits: number;
  error?: string;
};

async function one(q: BenchQuery, mode: 'cold' | 'warm'): Promise<R & { client: number }> {
  const t = performance.now();
  const r = await fetch(`${url}/search?mode=${mode}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ index, req: q.req, opts }),
  });
  const body = (await r.json()) as R;
  if (!r.ok || body.error) throw new Error(`${JSON.stringify(q.req)}: ${body.error ?? r.status}`);
  return { ...body, client: performance.now() - t };
}

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? 0;
};
const rows: Array<{ kind: string; q: unknown; cold: R; warm: R[] }> = [];
for (const q of suite) {
  const cold = await one(q, 'cold');
  await one(q, 'warm');
  const warm: R[] = [];
  for (let i = 0; i < 5; i++) warm.push(await one(q, 'warm'));
  rows.push({ kind: q.kind, q: q.req, cold, warm });
  process.stderr.write(
    `${q.kind.padEnd(8)} cold ${cold.ms.toFixed(0).padStart(5)} ms ${String(cold.gets).padStart(4)} GETs  warm ${pct(
      warm.map((w) => w.ms),
      50,
    ).toFixed(0)} ms  total ${cold.total}${cold.totalExact ? '' : '~'}  ${JSON.stringify(q.req).slice(0, 70)}\n`,
  );
}
mkdirSync(new URL('../results/segments/', import.meta.url), { recursive: true });
writeFileSync(
  new URL(`../results/segments/${label}.json`, import.meta.url),
  JSON.stringify({ index, opts, rows }, null, 1),
);

const kinds = [...new Set(rows.map((r) => r.kind))];
const line = (name: string, rs: typeof rows) => {
  const cold = rs.map((r) => r.cold.ms);
  const warm = rs.flatMap((r) => r.warm.map((w) => w.ms));
  const gets = rs.map((r) => r.cold.gets);
  const wgets = rs.flatMap((r) => r.warm.map((w) => w.gets));
  const mb = Math.max(
    ...rs.map((r) =>
      Math.max(r.cold.peakPages + r.cold.peakDecoded, ...r.warm.map((w) => w.peakPages + w.peakDecoded)),
    ),
  );
  const kb = rs.reduce((a, r) => a + r.cold.bytes, 0) / rs.length / 1024;
  return `| ${name} | ${pct(cold, 50).toFixed(0)} / ${pct(cold, 95).toFixed(0)} | ${pct(warm, 50).toFixed(0)} / ${pct(warm, 95).toFixed(0)} | ${(gets.reduce((a, b) => a + b, 0) / gets.length).toFixed(1)} | ${(wgets.reduce((a, b) => a + b, 0) / wgets.length).toFixed(2)} | ${kb.toFixed(0)} | ${(mb / 1048576).toFixed(1)} |`;
};
console.log(`\n${label} (${index}, opts ${optsJson})\n`);
console.log(
  '| Class | cold p50 / p95 ms | warm p50 / p95 ms | R2 GETs / query cold | R2 GETs / query warm | KB read cold | peak MB |',
);
console.log('| --- | --- | --- | --- | --- | --- | --- |');
for (const k of kinds)
  console.log(
    line(
      k,
      rows.filter((r) => r.kind === k),
    ),
  );
console.log(line('**all**', rows));
