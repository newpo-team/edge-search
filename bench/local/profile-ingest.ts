// Where does ingest time go? Tokenization vs SQLite writes (node:sqlite, file DB).
import { DatabaseSync } from 'node:sqlite';
import { rmSync } from 'node:fs';
import { resolveSchema } from '@edge-search/core';
import { SqliteIndex } from '@edge-search/sqlite';
import { nodeDriver } from '@edge-search/sqlite/node';
import { jobs, jobSchema } from '../generator/jobs.ts';

const N = Number(process.argv[2] ?? 20000);
const docs = [...jobs({ count: N })];
const s = resolveSchema(jobSchema);
let t = performance.now();
let terms = 0;
for (const d of docs)
  for (const f of s.textFields) terms += s.analyzer.terms(String((d as Record<string, unknown>)[f] ?? '')).length;
console.log('tokenize', Math.round(performance.now() - t), 'ms', 'terms/doc', Math.round(terms / N));
const path = '/tmp/claude-1000/-home-ubuntu/b83fc661-9452-44d4-a3ec-3a81f34d468e/scratchpad/prof.sqlite';
rmSync(path, { force: true });
const db = new DatabaseSync(path);
db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=OFF; PRAGMA cache_size=-262144');
const ix = new SqliteIndex({ driver: nodeDriver(db), name: 'jobs', schema: jobSchema });
t = performance.now();
await ix.upsert(docs);
const ms = performance.now() - t;
console.log(
  'upsert',
  Math.round(ms),
  'ms',
  Math.round(N / (ms / 1000)),
  'docs/s',
  'bytes/doc',
  Math.round(((await ix.stats()).bytes ?? 0) / N),
);
