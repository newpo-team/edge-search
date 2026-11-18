/**
 * Builds the benchmark tables (markdown) from bench/results: `tsx bench/report.ts > bench/results/summary.md`.
 * Prices: Cloudflare list prices beyond the included allowances (checked 2026-11-18).
 */
import { existsSync, readFileSync } from 'node:fs';

const PRICE = { rowRead: 0.001 / 1e6, rowWritten: 1 / 1e6, request: 0.3 / 1e6, cpuMs: 0.02 / 1e6, d1GbMonth: 0.75 };
const CPU_MS_PER_QUERY = 1.5; // measured on Cloudflare: p50 0.9 ms, p90 2.0 ms per search request (100k run)

type ByKind = Record<
  string,
  { server: { p50: number; p95: number; p99: number }; client: { p50: number }; rowsRead: { avg: number; max: number } }
>;
type Run = { stats: { shards: Array<{ docs: number; bytes: number }> }; queries: { byKind: ByKind; reps: number } };
type Build = {
  count: number;
  seconds: number;
  docsPerSecond: number;
  rowsWritten?: number;
  shards: Array<{ docs: number; bytes: number }>;
};

const read = <T>(p: string): T | null => (existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as T) : null);
const dir = new URL('./results/', import.meta.url).pathname;
const gb = (b: number) => (b / 1e9).toFixed(2);
const usd = (x: number) => (x < 0.01 ? `$${x.toFixed(4)}` : `$${x.toFixed(2)}`);
const perMillion = (rows: number) => 1e6 * (PRICE.request + CPU_MS_PER_QUERY * PRICE.cpuMs + rows * PRICE.rowRead);

const configs: Array<[string, string, number, string[]]> = [
  ['100k', '1', 100_000, ['l1-100k']],
  ['1M', '1', 1_000_000, ['l1-100k', 'l1-1m']],
  ['5M', '1', 5_000_000, ['l1-100k', 'l1-1m', 'l1-5m']],
  ['5M', '2', 5_000_000, ['l2-5m']],
  ['5M', '4', 5_000_000, ['l4-5m']],
];

const out: string[] = [];
out.push('### Scale × shards (local workerd D1; all 66 queries)\n');
out.push(
  '| Docs | Shards | Build (node) | Rows written (ingest) | Ingest cost¹ | Storage / shard | p50 / p95 / p99, local (shards sequential) | p50 / p95 / p99, one shard of the split (≈ parallel)³ | Rows read / query (avg) | $ / 1M queries² |',
);
out.push('|---|---|---|---|---|---|---|---|---|---|');
for (const [label, shards, docs, builds] of configs) {
  const tag = builds.at(-1)!.replace(/^l1-(100k|1m)$/, (m) => m);
  const run = read<Run>(`${dir}local/${shards === '1' ? `l1-${label.toLowerCase()}` : tag}.json`);
  if (!run) continue;
  const b = builds.map((x) => read<Build>(`${dir}local/build-${x}.json`)).filter((x): x is Build => !!x);
  const seconds = b.reduce((a, x) => a + x.seconds, 0);
  const rowsWritten = docs * 5; // measured 5.0 rows per document on D1 (local and remote)
  const sizes = run.stats.shards.map((s) => s.bytes);
  const all = run.queries.byKind.all!;
  const single = shards === '1' ? run : read<Run>(`${dir}local/l${shards}s-5m.json`);
  const s1 = single?.queries.byKind.all;
  out.push(
    `| ${label} | ${shards} | ${seconds ? `${Math.round(seconds / 60) || '<1'} min (${Math.round(docs / seconds)}/s)` : '—'} | ${(rowsWritten / 1e6).toFixed(1)}M | ${usd(rowsWritten * PRICE.rowWritten)} | ${sizes.map(gb).join(' / ')} GB | ${all.server.p50} / ${all.server.p95} / ${all.server.p99} ms | ${s1 ? `${s1.server.p50} / ${s1.server.p95} / ${s1.server.p99} ms` : '—'} | ${all.rowsRead.avg.toLocaleString('en-US')} | ${usd(perMillion(all.rowsRead.avg))} |`,
  );
}
out.push(
  '\n¹ At $1.00 per million rows written beyond the 50M included per month. ² Workers request + 1.5 ms CPU + rows read at list prices, all shards. ³ Local wrangler dev runs every D1 database on one thread, so shards run one after another; on Cloudflare each shard is a separate database and they run in parallel, so a sharded query takes about as long as its slowest shard plus a few ms of merging — estimated by querying one shard of the split alone (hash routing makes shards statistically identical).\n',
);

out.push('### Per query class\n');
const classes = ['keyword', 'prefix', 'filtered', 'faceted', 'typo', 'sorted', 'browse'];
const runs: Array<[string, string]> = [
  ['remote D1, 100k', 'remote/d1-100k'],
  ['local, 100k', 'local/l1-100k'],
  ['local, 1M', 'local/l1-1m'],
  ['local, 5M, 1 shard', 'local/l1-5m'],
  ['local, 5M, 2 shards (sequential)', 'local/l2-5m'],
  ['local, 5M, one of 2 shards', 'local/l2s-5m'],
  ['local, 5M, one of 2 shards, rankWindow 500k', 'local/l2s-5m-rw500k'],
  ['local, 5M, 4 shards (sequential)', 'local/l4-5m'],
  ['local, 5M, one of 4 shards', 'local/l4s-5m'],
  ['local, 5M, one of 4 shards, rankWindow 250k', 'local/l4s-5m-rw250k'],
];
out.push(`| Run | ${classes.map((c) => `${c} p50 / p95 ms · rows`).join(' | ')} |`);
out.push(`|---|${classes.map(() => '---').join('|')}|`);
for (const [label, f] of runs) {
  const r = read<Run>(`${dir}${f}.json`);
  if (!r) continue;
  out.push(
    `| ${label} | ${classes
      .map((c) => {
        const k = r.queries.byKind[c];
        return k ? `${k.server.p50} / ${k.server.p95} · ${k.rowsRead.avg.toLocaleString('en-US')}` : '—';
      })
      .join(' | ')} |`,
  );
}

out.push('\n### Cost per million queries by class (list prices)\n');
out.push(`| Run | ${classes.join(' | ')} |`);
out.push(`|---|${classes.map(() => '---').join('|')}|`);
for (const [label, f] of runs) {
  const r = read<Run>(`${dir}${f}.json`);
  if (!r) continue;
  out.push(
    `| ${label} | ${classes.map((c) => (r.queries.byKind[c] ? usd(perMillion(r.queries.byKind[c]!.rowsRead.avg)) : '—')).join(' | ')} |`,
  );
}

const remote = read<Run>(`${dir}remote/d1-100k.json`);
const local = read<Run>(`${dir}local/l1-100k.json`);
if (remote && local) {
  out.push('\n### Calibration: remote D1 vs local workerd D1 (100k docs, same data and queries)\n');
  out.push(
    'Rows read are identical for every class whose code path did not change between the two runs. The remote run predates the final defaults for exact sorts (`sortScanLimit` 100k → 20k) and short prefixes (`minPrefixLength` 3), which explains the sorted / prefix differences.\n',
  );
  out.push('| Class | rows read remote | rows read local | server p50 remote | server p50 local | client p50 remote |');
  out.push('|---|---|---|---|---|---|');
  for (const c of classes) {
    const a = remote.queries.byKind[c];
    const b = local.queries.byKind[c];
    if (a && b)
      out.push(
        `| ${c} | ${a.rowsRead.avg} | ${b.rowsRead.avg} | ${a.server.p50} ms | ${b.server.p50} ms | ${a.client.p50} ms |`,
      );
  }
}
console.log(out.join('\n'));
