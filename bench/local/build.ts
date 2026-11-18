/**
 * Builds benchmark shards offline with node:sqlite — the same SqliteIndex code and SQL the Worker runs — directly into
 * SQLite files (e.g. the local D1 files of `wrangler dev`, which are plain SQLite). One pass over the generated corpus
 * routes every document to its shard, like the sharded backend does.
 *
 *   tsx bench/local/build.ts --files a.sqlite,b.sqlite --start 0 --count 1000000
 */
import { DatabaseSync } from 'node:sqlite';
import { shardOf } from '@edge-search/core';
import { SqliteIndex } from '@edge-search/sqlite';
import { nodeDriver } from '@edge-search/sqlite/node';
import { jobs, jobSchema, type Job } from '../generator/jobs.ts';

const arg = (k: string, d?: string) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1]! : d;
};
const files = arg('files')!.split(',');
const start = Number(arg('start', '0'));
const count = Number(arg('count', '100000'));
const batch = Number(arg('batch', '4000'));

const dbs = files.map((f) => {
  const db = new DatabaseSync(f);
  db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=OFF; PRAGMA cache_size=-131072');
  return db;
});
const idx = dbs.map(
  (db) => new SqliteIndex<Job>({ driver: nodeDriver(db), name: 'jobs', schema: jobSchema, window: 1000 }),
);
const bufs: Job[][] = files.map(() => []);
const t0 = performance.now();
let rows = 0;
let n = 0;
for (const j of jobs({ start, count })) {
  const s = shardOf(j.id, files.length);
  bufs[s]!.push(j);
  if (bufs[s]!.length >= batch) {
    rows += (await idx[s]!.upsert(bufs[s]!)).rowsWritten ?? 0;
    bufs[s] = [];
  }
  if (++n % 250_000 === 0) {
    const el = (performance.now() - t0) / 1000;
    process.stderr.write(`${n}/${count} ${Math.round(n / el)} docs/s\n`);
  }
}
for (let s = 0; s < files.length; s++) if (bufs[s]!.length) rows += (await idx[s]!.upsert(bufs[s]!)).rowsWritten ?? 0;
const seconds = (performance.now() - t0) / 1000;
const maintain = [];
if (process.argv.includes('--maintain'))
  for (const ix of idx) {
    const t = performance.now();
    const terms = await ix.refreshTerms();
    const facets = await ix.refreshStats();
    maintain.push({ ms: Math.round(performance.now() - t), terms: terms.terms, facetRows: facets.rowsRead });
  }
for (const db of dbs) db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
const shards = [];
for (const ix of idx) shards.push(await ix.stats());
for (const db of dbs) db.close();
console.log(
  JSON.stringify({
    start,
    count,
    seconds: Math.round(seconds),
    docsPerSecond: Math.round(count / seconds),
    rowsWritten: rows,
    maintain,
    shards,
  }),
);
