// Bytes per document for index options (node:sqlite file DB; same layout as D1 / DO SQLite).
import { DatabaseSync } from 'node:sqlite';
import { rmSync } from 'node:fs';
import { SqliteIndex } from '@edge-search/sqlite';
import { nodeDriver } from '@edge-search/sqlite/node';
import { jobs, jobSchema } from '../generator/jobs.ts';

const N = Number(process.argv[2] ?? 50000);
const docs = [...jobs({ count: N })];
const dir = process.env.TMPDIR ?? '/tmp';
for (const [label, o] of [
  ['prefix [2,3] + 2 sort indexes', {}],
  ['prefix [3]', { prefixIndex: [3] }],
  ['no prefix index', { prefixIndex: false }],
  ['no prefix, no sort indexes', { prefixIndex: false, indexSortable: false }],
] as const) {
  const path = `${dir}/variant.sqlite`;
  rmSync(path, { force: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=OFF');
  const ix = new SqliteIndex({ driver: nodeDriver(db), name: 'jobs', schema: jobSchema, ...o });
  await ix.upsert(docs);
  db.exec("INSERT INTO jobs_fts(jobs_fts) VALUES('optimize')");
  db.exec('VACUUM');
  const bytes = (await ix.stats()).bytes!;
  const tables = db
    .prepare('SELECT name, sum(pgsize) AS b FROM dbstat GROUP BY name ORDER BY b DESC LIMIT 6')
    .all() as Array<{ name: string; b: number }>;
  console.log(
    label.padEnd(32),
    Math.round(bytes / N),
    'B/doc',
    tables.map((t) => `${t.name}=${Math.round(t.b / N)}`).join(' '),
  );
  db.close();
}
