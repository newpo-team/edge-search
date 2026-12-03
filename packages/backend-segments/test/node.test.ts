import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { jobs, jobSchema, type Job } from '../../../bench/generator/jobs.js';
import { suite } from '../../../bench/queries.js';
import { buildSegments, cli, fsStore } from '../node/index.js';
import { memoryStore, SegmentsIndex } from '../src/index.js';

const dirs: string[] = [];
const tmp = async () => {
  const d = await mkdtemp(join(tmpdir(), 'es-seg-'));
  dirs.push(d);
  return d;
};
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

describe('offline builds', () => {
  it('spilled, multi-segment offline builds answer like an in-memory build', async () => {
    const docs = [...jobs({ seed: 9, count: 5000 })];
    const dir = await tmp();
    const store = fsStore(join(dir, 'index'));
    const metas = await buildSegments(docs, {
      schema: jobSchema as never,
      store,
      prefix: 'jobs',
      segmentDocs: 2000,
      spillDir: join(dir, 'spill'),
      spillBytes: 64 << 10, // force many runs
    });
    expect(metas.map((m) => m.docs)).toEqual([2000, 2000, 1000]);
    const off = new SegmentsIndex<Job>({ store, name: 'jobs', schema: jobSchema as never });
    await off.attach(metas);
    const mem = new SegmentsIndex<Job>({
      store: memoryStore(),
      name: 'jobs',
      schema: jobSchema as never,
      maxWriteDocs: 5000,
    });
    for (let i = 0; i < 5000; i += 2000) await mem.upsert(docs.slice(i, i + 2000));
    for (const q of suite) {
      const a = await off.search(q.req);
      const b = await mem.search(q.req);
      expect(
        a.hits.map((h) => h.id),
        JSON.stringify(q.req),
      ).toEqual(b.hits.map((h) => h.id));
      expect(a.total).toBe(b.total);
    }
  }, 60_000);

  it('es-segments build / info / merge / gc on a directory', async () => {
    const dir = await tmp();
    const input = join(dir, 'docs.ndjson');
    await writeFile(input, [...jobs({ seed: 11, count: 900 })].map((d) => JSON.stringify(d)).join('\n'));
    const schemaFile = join(dir, 'schema.json');
    await writeFile(schemaFile, JSON.stringify(jobSchema));
    const base = ['--schema', schemaFile, '--name', 'jobs', '--target', join(dir, 'ix')];
    await cli(['build', ...base, '--input', input, '--segment-docs', '300']);
    await cli(['build', ...base, '--input', input, '--segment-docs', '1000', '--dedupe']);
    const ix = new SegmentsIndex<Job>({ store: fsStore(join(dir, 'ix')), name: 'jobs', schema: jobSchema as never });
    expect((await ix.manifest(true)).segments).toHaveLength(4);
    expect(await ix.count()).toBe(900); // the second build replaced every id
    await cli(['merge', ...base, '--all']);
    expect((await ix.manifest(true)).segments).toHaveLength(1);
    expect(await ix.count()).toBe(900);
    await cli(['gc', ...base, '--keep', '1', '--grace-ms', '-1']);
    expect((await ix.search({ q: 'nurse', limit: 5 })).hits).toHaveLength(5);
  }, 60_000);
});
