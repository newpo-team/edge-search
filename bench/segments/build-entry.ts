/**
 * Builds a slice of the synthetic job corpus into segments and uploads them through the bench Worker's store route
 * (no attach: the runner attaches all slices in order). Bundled with esbuild and run on a Modal CPU container.
 *
 *   node build.mjs --url https://<worker>/store --index jobs10m --seed 1 --start 0 --count 1000000 [--segment-docs N]
 *   (token: ES_STORE_TOKEN)
 */
import { writeFileSync } from 'node:fs';
import { buildSegments, httpStore } from '@edge-search/segments/node';
import { jobs, jobSchema } from '../generator/jobs.js';

const arg = (k: string, d?: string) => {
  const i = process.argv.indexOf(`--${k}`);
  const v = i >= 0 ? process.argv[i + 1] : d;
  if (v === undefined) throw new Error(`--${k} is required`);
  return v;
};
const start = Number(arg('start', '0'));
const count = Number(arg('count'));
const t0 = Date.now();
const metas = await buildSegments(jobs({ seed: Number(arg('seed', '1')), start, count }), {
  schema: jobSchema as never,
  store: httpStore({ url: arg('url'), token: process.env.ES_STORE_TOKEN }),
  prefix: arg('index'),
  segmentDocs: Number(arg('segment-docs', String(count))),
  stampBase: start,
  spillDir: arg('spill-dir', '/tmp/es-spill'),
  spillBytes: Number(arg('spill-mb', '768')) << 20,
  onProgress: (d) =>
    console.error(
      `${((Date.now() - t0) / 1000).toFixed(0)}s ${d} docs, rss ${Math.round(process.memoryUsage().rss / 1e6)} MB`,
    ),
});
const out = arg('out', '/tmp/metas.json');
writeFileSync(out, JSON.stringify(metas));
console.error(
  `done ${count} docs in ${((Date.now() - t0) / 1000).toFixed(0)}s, peak rss ${Math.round(process.resourceUsage().maxRSS / 1024)} MB`,
);
