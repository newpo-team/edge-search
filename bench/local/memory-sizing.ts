// Memory backend sizing: snapshot size (gzip), snapshot load time, heap, query latency for N job postings.
import { gzip, gunzipText } from '@edge-search/core';
import { MemoryIndex } from '@edge-search/memory';
import { jobs, jobSchema, type Job } from '../generator/jobs.ts';
import { suite } from '../queries.ts';

for (const n of [10_000, 25_000, 50_000]) {
  const docs = [...jobs({ count: n })];
  let t = performance.now();
  const ix = new MemoryIndex<Job>('jobs', jobSchema, '1', docs);
  ix.searchSync({ limit: 1 });
  const build = performance.now() - t;
  const gz = await gzip(JSON.stringify(ix.toSnapshot()));
  t = performance.now();
  const back = MemoryIndex.fromSnapshot<Job>(jobSchema, JSON.parse(await gunzipText(gz)));
  const load = performance.now() - t;
  const lat: number[] = [];
  for (const b of suite) {
    const s = performance.now();
    back.searchSync(b.req);
    lat.push(performance.now() - s);
  }
  lat.sort((a, b) => a - b);
  const p = (q: number) => lat[Math.floor(q * lat.length)]!.toFixed(1);
  console.log(
    JSON.stringify({
      docs: n,
      buildMs: Math.round(build),
      snapshotMB: +(gz.byteLength / 1e6).toFixed(1),
      loadMs: Math.round(load),
      heapMB: Math.round(process.memoryUsage().heapUsed / 1e6),
      queryP50: p(0.5),
      queryP95: p(0.95),
      queryMax: lat.at(-1)!.toFixed(1),
    }),
  );
}
