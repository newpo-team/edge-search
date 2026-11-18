/**
 * Maps local D1 files (wrangler dev persistence) to bench layouts: after loading marker documents with seed = layout
 * (ids `j<layout>-…`) through the bench Worker, each file's ids tell its layout and shard.
 */
import { DatabaseSync } from 'node:sqlite';
import { readdirSync } from 'node:fs';
import { shardOf } from '@edge-search/core';

const dir = process.argv[2]!;
const out: Record<string, string> = {};
for (const f of readdirSync(dir).filter((x) => x.endsWith('.sqlite') && x !== 'metadata.sqlite')) {
  const db = new DatabaseSync(`${dir}/${f}`, { readOnly: true });
  try {
    const ids = (
      db.prepare("SELECT id FROM jobs_docs WHERE id NOT LIKE 'j1-%' LIMIT 20").all() as Array<{ id: string }>
    ).map((r) => r.id);
    const one = db.prepare("SELECT count(*) AS n FROM jobs_docs WHERE id LIKE 'j1-%'").get() as { n: number };
    if (!ids.length && one.n) out['1:0'] = `${dir}/${f}`;
    else if (ids.length) {
      const layout = Number(ids[0]!.slice(1, ids[0]!.indexOf('-')));
      out[`${layout}:${shardOf(ids[0]!, layout)}`] = `${dir}/${f}`;
    }
  } catch {
    /* not a bench db */
  } finally {
    db.close();
  }
}
console.log(JSON.stringify(out, null, 2));
