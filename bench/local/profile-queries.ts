// Times every suite query in-process with node:sqlite against a built shard file (no Worker, no D1 overhead).
import { DatabaseSync } from 'node:sqlite';
import { SqliteIndex } from '@edge-search/sqlite';
import { nodeDriver } from '@edge-search/sqlite/node';
import { jobSchema } from '../generator/jobs.ts';
import { suite } from '../queries.ts';

const db = new DatabaseSync(process.argv[2]!, { readOnly: true });
const ix = new SqliteIndex({ driver: nodeDriver(db), name: 'jobs', schema: jobSchema, window: 1000 });
for (const b of suite) {
  await ix.search(b.req);
  const t = performance.now();
  const r = await ix.search(b.req);
  const ms = performance.now() - t;
  console.log(
    `${ms.toFixed(1).padStart(8)} ms  ${b.kind.padEnd(8)} trips=${r.meta?.roundTrips} total=${r.total}${r.totalExact ? '' : '~'}  ${JSON.stringify(b.req).slice(0, 110)}`,
  );
}
