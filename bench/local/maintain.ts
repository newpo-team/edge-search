// Runs refreshTerms + refreshStats on shard files (node:sqlite), reporting time per shard.
import { DatabaseSync } from 'node:sqlite';
import { SqliteIndex } from '@edge-search/sqlite';
import { nodeDriver } from '@edge-search/sqlite/node';
import { jobSchema } from '../generator/jobs.ts';

for (const f of process.argv[2]!.split(',')) {
  const db = new DatabaseSync(f);
  db.exec('PRAGMA synchronous=OFF; PRAGMA cache_size=-131072');
  const ix = new SqliteIndex({ driver: nodeDriver(db), name: 'jobs', schema: jobSchema, window: 1000 });
  let t = performance.now();
  const terms = await ix.refreshTerms();
  const termsMs = Math.round(performance.now() - t);
  t = performance.now();
  const facets = await ix.refreshStats();
  console.log(
    JSON.stringify({
      file: f.slice(-20),
      termsMs,
      terms: terms.terms,
      facetsMs: Math.round(performance.now() - t),
      facetRows: facets.rowsRead,
    }),
  );
  db.close();
}
