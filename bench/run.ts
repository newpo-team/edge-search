/**
 * Benchmark client: loads the synthetic corpus through the bench Worker and runs the query suite.
 *
 *   node --experimental-strip-types bench/run.ts --base http://127.0.0.1:8787 --layout 4 --load 1000000 --chunk 20000
 *   node --experimental-strip-types bench/run.ts --base https://… --key $BENCH_KEY --layout 1 --queries --reps 10 --out bench/results/x.json
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { suite, type BenchQuery } from './queries.ts';

const arg = (k: string, d?: string) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? (process.argv[i + 1] ?? '') : d;
};
const has = (k: string) => process.argv.includes(`--${k}`);
const base = arg('base', 'http://127.0.0.1:8787')!;
const layout = arg('layout', '1')!;
const extra =
  (arg('rankWindow') ? `&rankWindow=${arg('rankWindow')}` : '') +
  (arg('opts') ? `&opts=${encodeURIComponent(arg('opts')!)}` : '') +
  (has('geo') ? '&geo=1' : '');
const key = arg('key', process.env.BENCH_KEY);
const headers: Record<string, string> = {
  'content-type': 'application/json',
  ...(key ? { authorization: `Bearer ${key}` } : {}),
};

async function call(path: string, body?: unknown): Promise<{ data: Record<string, unknown>; ms: number }> {
  const t = performance.now();
  for (let attempt = 0; ; attempt++) {
    let problem: string;
    try {
      const r = await fetch(`${base}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await r.text();
      if (r.ok) return { data: JSON.parse(text) as Record<string, unknown>, ms: performance.now() - t };
      problem = `${r.status} ${text.slice(0, 500)}`;
    } catch (e) {
      problem = String(e);
    }
    if (attempt >= 3) throw new Error(`${path} → ${problem}`);
    await new Promise((res) => setTimeout(res, 2000 * (attempt + 1)));
  }
}

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]! : 0;
};
const round = (x: number, d = 1) => Math.round(x * 10 ** d) / 10 ** d;

const out: Record<string, unknown> = {
  base: base.replace(/\/\/([^.]+)\.[^.]+\.workers\.dev/, '//$1.<account>.workers.dev'),
  layout,
  at: new Date().toISOString(),
};

if (has('load')) {
  const total = Number(arg('load'));
  const chunk = Number(arg('chunk', '20000'));
  const from = Number(arg('from', '0'));
  const t0 = performance.now();
  let rowsWritten = 0;
  let rowsRead = 0;
  for (let start = from; start < from + total; start += chunk) {
    const n = Math.min(chunk, from + total - start);
    const { data } = await call(`/load?layout=${layout}&start=${start}&count=${n}`, {});
    rowsWritten += Number(data.rowsWritten ?? 0);
    rowsRead += Number(data.rowsRead ?? 0);
    const done = start + n - from;
    const el = (performance.now() - t0) / 1000;
    process.stderr.write(
      `loaded ${done}/${total} in ${round(el)} s (${Math.round(done / el)} docs/s) rowsWritten ${rowsWritten}\n`,
    );
  }
  out.load = {
    docs: total,
    seconds: round((performance.now() - t0) / 1000),
    rowsWritten,
    rowsRead,
    rowsWrittenPerDoc: round(rowsWritten / total, 3),
  };
}

if (has('maintain')) {
  const { data, ms } = await call(`/maintain?layout=${layout}`, {});
  out.maintain = { ms: round(ms), ...data };
}

if (has('stats') || has('queries')) {
  const { data } = await call(`/stats?layout=${layout}${has('geo') ? '&geo=1' : ''}`);
  out.stats = data;
}

if (has('queries')) {
  const reps = Number(arg('reps', '5'));
  const rows: Array<{
    kind: string;
    q: string;
    client: number[];
    server: number[];
    took: number[];
    rowsRead: number;
    total: number;
    exact: boolean;
    hits: number;
    suggestion?: string;
  }> = [];
  // Warm-up: one pass.
  for (const b of suite) await call(`/search?layout=${layout}${extra}`, b.req);
  for (const b of suite as BenchQuery[]) {
    const r = {
      kind: b.kind,
      q: JSON.stringify(b.req),
      client: [] as number[],
      server: [] as number[],
      took: [] as number[],
      rowsRead: 0,
      total: 0,
      exact: true,
      hits: 0,
      suggestion: undefined as string | undefined,
    };
    for (let i = 0; i < reps; i++) {
      const { data, ms } = await call(`/search?layout=${layout}${extra}`, b.req);
      r.client.push(ms);
      r.server.push(Number((data.server as { ms: number }).ms));
      r.took.push(Number(data.took));
      r.rowsRead = Number((data.meta as { rowsRead?: number })?.rowsRead ?? 0);
      r.total = Number(data.total);
      r.exact = Boolean(data.totalExact);
      r.hits = (data.hits as unknown[]).length;
      r.suggestion = data.suggestion as string | undefined;
    }
    rows.push(r);
  }
  const byKind: Record<string, unknown> = {};
  for (const kind of [...new Set(rows.map((r) => r.kind)), 'all']) {
    const rs = rows.filter((r) => kind === 'all' || r.kind === kind);
    const client = rs.flatMap((r) => r.client);
    const server = rs.flatMap((r) => r.server);
    byKind[kind] = {
      queries: rs.length,
      samples: client.length,
      client: { p50: round(pct(client, 50)), p95: round(pct(client, 95)), p99: round(pct(client, 99)) },
      server: { p50: round(pct(server, 50)), p95: round(pct(server, 95)), p99: round(pct(server, 99)) },
      rowsRead: {
        avg: Math.round(rs.reduce((a, r) => a + r.rowsRead, 0) / rs.length),
        max: Math.max(...rs.map((r) => r.rowsRead)),
      },
    };
  }
  out.queries = {
    reps,
    byKind,
    detail: rows.map((r) => ({
      ...r,
      client: undefined,
      server: undefined,
      took: undefined,
      p50: round(pct(r.server, 50)),
    })),
  };
}

const file = arg('out');
if (file) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(out, null, 2));
}
console.log(
  JSON.stringify(
    has('queries') ? { ...out, queries: { byKind: (out.queries as { byKind: unknown }).byKind } } : out,
    null,
    2,
  ),
);
