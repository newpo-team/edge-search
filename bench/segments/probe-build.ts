// Local throughput probe: build N docs into a temp dir and report docs/s and bytes/doc. Keep N small locally.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSegments, fsStore } from '@edge-search/segments/node';
import { jobs, jobSchema } from '../generator/jobs.js';

const n = Number(process.argv[2] ?? 20000);
const dir = await mkdtemp(join(tmpdir(), 'es-probe-'));
const t0 = performance.now();
const metas = await buildSegments(jobs({ seed: 1, count: n }), {
  schema: jobSchema as never,
  store: fsStore(dir),
  prefix: 'jobs',
  spillDir: join(dir, 'spill'),
});
const s = (performance.now() - t0) / 1000;
const bytes = metas.reduce((a, m) => a + Object.values(m.sizes).reduce((x, y) => x + y, 0), 0);
const by: Record<string, number> = {};
for (const m of metas)
  for (const [k, v] of Object.entries(m.sizes)) by[k.replace(/\.\d+$/, '')] = (by[k.replace(/\.\d+$/, '')] ?? 0) + v;
console.log(
  JSON.stringify({
    n,
    seconds: s.toFixed(1),
    docsPerSec: Math.round(n / s),
    bytesPerDoc: Math.round(bytes / n),
    perObject: Object.fromEntries(Object.entries(by).map(([k, v]) => [k, Math.round(v / n)])),
    heapMB: Math.round(process.memoryUsage().rss / 1e6),
  }),
);
await rm(dir, { recursive: true, force: true });
