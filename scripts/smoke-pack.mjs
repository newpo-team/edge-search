// Smoke test of the packed tarballs (CI pack job): install them in a clean project and run a search per backend.
/* global console */
import { DatabaseSync } from 'node:sqlite';
import { SqliteIndex } from '@edge-search/sqlite';
import { nodeDriver } from '@edge-search/sqlite/node';
import { MemoryIndex } from '@edge-search/memory';
import { ShardedIndex } from '@edge-search/sharded';
import { memoryStore, SegmentsIndex } from '@edge-search/segments';
const schema = { id: 'id', fields: { title: { weight: 2 }, body: {} }, filterable: ['tag'], facets: ['tag'] };
const docs = [
  { id: '1', title: 'Registered Nurse', body: 'ICU', tag: 'health' },
  { id: '2', title: 'Software Engineer', body: 'Go', tag: 'tech' },
];
const a = new SqliteIndex({ driver: nodeDriver(new DatabaseSync(':memory:')), name: 'x', schema });
await a.upsert(docs);
const m = new MemoryIndex('x', schema, '1', docs);
const s = new ShardedIndex({ name: 'x', schema, shards: [new MemoryIndex('a', schema), new MemoryIndex('b', schema)] });
await s.upsert(docs);
const g = new SegmentsIndex({ store: memoryStore(), name: 'x', schema });
await g.upsert(docs);
for (const ix of [a, m, s, g]) {
  const r = await ix.search({ q: 'registred nurse', facets: ['tag'] });
  console.log(
    ix.backend,
    r.hits.map((h) => h.id),
    r.suggestion,
    JSON.stringify(r.facets),
  );
}
