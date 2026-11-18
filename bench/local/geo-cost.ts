// Storage and rows read with and without geo (node:sqlite; same layout as D1). Rows written per document are
// unchanged: the cell tokens go into the document's single FTS row.
import { DatabaseSync } from 'node:sqlite';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { SqliteIndex } from '@edge-search/sqlite';
import { nodeDriver } from '@edge-search/sqlite/node';
import { jobs, jobSchema } from '../generator/jobs.ts';

const N = 20000;
const pts: Array<[number, number]> = [
  [40.71, -74.0],
  [34.05, -118.24],
  [41.88, -87.63],
  [29.76, -95.37],
  [47.61, -122.33],
];
const docs = [...jobs({ count: N })].map((d, i) => ({
  ...d,
  lat: pts[i % 5]![0] + ((i * 7) % 100) / 200,
  lng: pts[i % 5]![1] + ((i * 13) % 100) / 200,
}));
for (const geo of [false, true]) {
  const path = `${tmpdir()}/es-geo-${geo}.sqlite`;
  rmSync(path, { force: true });
  const db = new DatabaseSync(path);
  const ix = new SqliteIndex({
    driver: nodeDriver(db),
    name: 'j',
    schema: { ...jobSchema, ...(geo ? { geo: { lat: 'lat', lng: 'lng' } } : {}) },
  });
  await ix.upsert(docs);
  db.exec("INSERT INTO j_fts(j_fts) VALUES('optimize'); VACUUM");
  const bytes = (await ix.stats()).bytes!;
  let extra = '';
  if (geo) {
    const r = await ix.search({ q: 'nurse', near: { lat: 40.71, lng: -74.0, radiusKm: 25 }, facets: ['state'] });
    const s = await ix.search({ near: { lat: 40.71, lng: -74.0, radiusKm: 25 }, sort: [{ field: '_distance' }] });
    extra = `near+q total ${r.total}, near-only sorted total ${s.total}`;
  }
  console.log(`geo=${geo} ${Math.round(bytes / N)} B/doc ${extra}`);
  db.close();
  rmSync(path, { force: true });
}
