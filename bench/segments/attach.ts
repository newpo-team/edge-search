import { readFileSync } from 'node:fs';
import { httpStore } from '@edge-search/segments/node';
import { SegmentsIndex } from '@edge-search/segments';
import { jobSchema } from '../generator/jobs.js';
const [index, metasFile] = process.argv.slice(2);
const ix = new SegmentsIndex({
  store: httpStore({ url: process.env.ES_BENCH_URL + '/store', token: process.env.ES_STORE_TOKEN }),
  name: index!,
  schema: jobSchema as never,
});
const m = await ix.attach(JSON.parse(readFileSync(metasFile!, 'utf8')));
console.log('attached gen', m.generation, 'docs', m.docs, 'segments', m.segments.length);
