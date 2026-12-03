/**
 * Focused benchmark for the query shapes that dominated a production job-board index (exact sorts, distance sorts,
 * broad relevance queries under `rankWindow`, cursor pages). Runs against the bench Worker on a shard built with
 * `build.ts --geo` (and optionally `--sparse`), prints one line per shape and writes JSON.
 *
 *   npx tsx bench/perf.ts --base http://127.0.0.1:8791 --layout 1 --reps 5 --opts '{"rankWindow":500000}' --out x.json
 */
import { writeFile } from 'node:fs/promises';
import type { SearchRequest } from '@edge-search/core';

const arg = (k: string, d?: string) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? (process.argv[i + 1] ?? '') : d;
};
const base = arg('base', 'http://127.0.0.1:8791')!;
const layout = arg('layout', '1')!;
const reps = Number(arg('reps', '5'));
const opts = arg('opts');
const only = arg('only');
const qs = `layout=${layout}&geo=1${opts ? `&opts=${encodeURIComponent(opts)}` : ''}`;

const NYC = { lat: 40.71, lng: -74.01 };
const AUSTIN = { lat: 30.27, lng: -97.74 };
const shapes: Array<{ name: string; req: SearchRequest; pages?: number }> = [
  { name: 'rank broad "engineer"', req: { q: 'engineer', limit: 25, prefix: false } },
  { name: 'rank broad "registered nurse"', req: { q: 'registered nurse', limit: 25, prefix: false } },
  { name: 'rank narrow "kubernetes terraform"', req: { q: 'kubernetes terraform', limit: 25, prefix: false } },
  { name: 'sort posted, filter state=TX', req: { filters: { state: 'TX' }, sort: [{ field: 'posted_day', dir: 'desc' }], limit: 25 } },
  { name: 'sort posted, filter category', req: { filters: { category: 'Healthcare' }, sort: [{ field: 'posted_day', dir: 'desc' }], limit: 25 } },
  { name: 'sort posted, 2 filters', req: { filters: { state: 'CA', seniority: 'Senior' }, sort: [{ field: 'posted_day', dir: 'desc' }], limit: 25 } },
  { name: 'sort posted, "data scientist"', req: { q: 'data scientist', prefix: false, sort: [{ field: 'posted_day', dir: 'desc' }], limit: 25 } },
  { name: 'sort salary, "nurse"', req: { q: 'nurse', prefix: false, sort: [{ field: 'salary_max', dir: 'desc' }], limit: 25 } },
  { name: 'sort 2 keys, filter state=NY', req: { filters: { state: 'NY' }, sort: [{ field: 'salary_max', dir: 'desc' }, { field: 'posted_day', dir: 'desc' }], limit: 25 } },
  { name: 'sort posted, city=Denver', req: { filters: { city: 'Denver' }, sort: [{ field: 'posted_day', dir: 'desc' }], limit: 25 } },
  { name: 'sort posted, city=Boise', req: { filters: { city: 'Boise' }, sort: [{ field: 'posted_day', dir: 'desc' }], limit: 25 } },
  { name: 'sort posted, "pharmacist"', req: { q: 'pharmacist', prefix: false, sort: [{ field: 'posted_day', dir: 'desc' }], limit: 25 } },
  { name: 'sort salary, "kubernetes terraform"', req: { q: 'kubernetes terraform', prefix: false, sort: [{ field: 'salary_max', dir: 'desc' }], limit: 25 } },
  { name: 'sort 2 keys, city=Denver', req: { filters: { city: 'Denver' }, sort: [{ field: 'salary_max', dir: 'desc' }, { field: 'posted_day', dir: 'desc' }], limit: 25 } },
  { name: 'sort posted, city=Denver, pages 1-5', req: { filters: { city: 'Denver' }, sort: [{ field: 'posted_day', dir: 'desc' }], limit: 25 }, pages: 5 },
  { name: 'near Denver 40 km, _distance', req: { near: { lat: 39.74, lng: -104.99, radiusKm: 40 }, sort: [{ field: '_distance' }], limit: 25 } },
  { name: 'near Boise 30 km, _distance', req: { near: { lat: 43.62, lng: -116.2, radiusKm: 30 }, sort: [{ field: '_distance' }], limit: 25 } },
  { name: 'near Denver 40 km + "engineer", _distance', req: { q: 'engineer', prefix: false, near: { lat: 39.74, lng: -104.99, radiusKm: 40 }, sort: [{ field: '_distance' }], limit: 25 } },
  { name: 'near Denver, _distance, pages 1-5', req: { near: { lat: 39.74, lng: -104.99, radiusKm: 40 }, sort: [{ field: '_distance' }], limit: 25 }, pages: 5 },
  { name: 'sort posted, cursor pages 1-5', req: { filters: { state: 'TX' }, sort: [{ field: 'posted_day', dir: 'desc' }], limit: 25 }, pages: 5 },
  { name: 'near NYC 80 km, _distance', req: { near: { ...NYC, radiusKm: 80 }, sort: [{ field: '_distance' }], limit: 25 } },
  { name: 'near Austin 40 km, _distance', req: { near: { ...AUSTIN, radiusKm: 40 }, sort: [{ field: '_distance' }], limit: 25 } },
  { name: 'near NYC 80 km + "engineer", _distance', req: { q: 'engineer', prefix: false, near: { ...NYC, radiusKm: 80 }, sort: [{ field: '_distance' }], limit: 25 } },
  { name: 'near NYC 80 km + "engineer", relevance', req: { q: 'engineer', prefix: false, near: { ...NYC, radiusKm: 80 }, limit: 25 } },
  { name: 'near NYC, _distance, cursor pages 1-5', req: { near: { ...NYC, radiusKm: 80 }, sort: [{ field: '_distance' }], limit: 25 }, pages: 5 },
]; // prettier-ignore

async function search(req: SearchRequest): Promise<Record<string, unknown> & { meta?: Record<string, unknown> }> {
  const r = await fetch(`${base}/search?${qs}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(req),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${r.status} ${text.slice(0, 400)}`);
  return JSON.parse(text);
}

const pct = (xs: number[], p: number) =>
  [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))]!;
const out = [];
for (const s of shapes) {
  if (only && !s.name.includes(only)) continue;
  const times: number[] = [];
  let rows = 0;
  let trips = 0;
  let last: Record<string, unknown> & { meta?: Record<string, unknown> } = {};
  for (let i = 0; i <= reps; i++) {
    let req: SearchRequest = s.req;
    let ms = 0;
    let rr = 0;
    let tt = 0;
    for (let p = 0; p < (s.pages ?? 1); p++) {
      const r = await search(req);
      ms += Number((r.server as { ms: number }).ms);
      rr += Number(r.meta?.rowsRead ?? 0);
      tt += Number(r.meta?.roundTrips ?? 0);
      last = r;
      if (!r.cursor) break;
      req = { ...s.req, cursor: String(r.cursor) };
    }
    if (i === 0) continue; // warm-up
    times.push(ms);
    rows = rr;
    trips = tt;
  }
  const row = {
    name: s.name,
    p50: pct(times, 50),
    p95: pct(times, 95),
    rowsRead: rows,
    trips,
    total: last.total,
    exact: last.totalExact,
    sortExact: last.meta?.sortExact ?? true,
    hits: (last.hits as unknown[]).length,
    firstIds: (last.hits as Array<{ id: string }>).slice(0, 3).map((h) => h.id),
  };
  out.push(row);
  console.log(
    `${s.name.padEnd(42)} p50 ${String(row.p50).padStart(5)} ms  p95 ${String(row.p95).padStart(5)} ms  rows ${String(rows).padStart(8)}  trips ${trips}  total ${row.total}${row.exact ? '' : '~'}${row.sortExact === false ? '  sortExact=false' : ''}`,
  );
}
if (arg('out'))
  await writeFile(arg('out')!, JSON.stringify({ at: new Date().toISOString(), opts, shapes: out }, null, 2));
