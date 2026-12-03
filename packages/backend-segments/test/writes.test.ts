import { describe, expect, it } from 'vitest';
import { jobs, jobSchema, type Job } from '../../../bench/generator/jobs.js';
import { memoryStore, mergePlan, SegmentsIndex } from '../src/index.js';

const make = (store = memoryStore(), name = 'w') =>
  new SegmentsIndex<Job>({ store, name, schema: jobSchema as never, pages: { pageSize: 4096 }, manifestTtlMs: 0 });

describe('segments writes', () => {
  it('readers keep a consistent snapshot while writers commit new generations', async () => {
    const store = memoryStore();
    const ix = make(store);
    const docs = [...jobs({ seed: 1, count: 300 })];
    await ix.upsert(docs.slice(0, 200));
    const old = await ix.manifest();
    await ix.upsert(docs.slice(200));
    await ix.remove(docs.slice(0, 50).map((d) => d.id));
    expect(await ix.count()).toBe(250);
    expect(old.docs).toBe(200);
    expect((await ix.manifest()).generation).toBe(old.generation + 2);
  });

  it('concurrent writers never lose a commit (conditional pointer swap)', async () => {
    const store = memoryStore();
    const a = make(store);
    const b = make(store);
    const docs = [...jobs({ seed: 2, count: 80 })];
    await Promise.all([
      a.upsert(docs.slice(0, 20)),
      b.upsert(docs.slice(20, 40)),
      a.upsert(docs.slice(40, 60)),
      b.upsert(docs.slice(60, 80)),
    ]);
    expect(await make(store).count()).toBe(80);
    expect((await make(store).search({ limit: 100 })).total).toBe(80);
  });

  it('compacts by tier, keeps stamps, order and tombstones, and gc removes unreferenced objects', async () => {
    const store = memoryStore();
    const ix = make(store);
    const docs = [...jobs({ seed: 3, count: 120 })];
    for (let i = 0; i < 120; i += 10) await ix.upsert(docs.slice(i, i + 10));
    await ix.remove(['j3-15', 'j3-101']);
    await ix.upsert([{ ...docs[3]!, title: 'Updated Title Xylophone' }]);
    const before = (await ix.search({ limit: 200 })).hits.map((h) => h.id);
    const m = await ix.manifest(true);
    expect(m.segments).toHaveLength(13);
    expect(mergePlan(m, { mergeFactor: 4 }).length).toBeGreaterThan(0);
    const r = await ix.compact({ mergeFactor: 4 });
    expect(r.merged.length).toBeGreaterThan(0);
    const after = await ix.manifest(true);
    expect(after.segments.length).toBeLessThan(13);
    expect(await ix.count()).toBe(118);
    expect((await ix.search({ limit: 200 })).hits.map((h) => h.id)).toEqual(before);
    expect((await ix.search({ q: 'xylophone' })).hits.map((h) => h.id)).toEqual(['j3-3']);
    // cursors survive the merge (they carry stamps, not positions)
    const p1 = await ix.search({ limit: 7 });
    await ix.compact({ mergeFactor: 2 });
    const p2 = await ix.search({ limit: 7, cursor: p1.cursor! });
    expect(p2.hits.map((h) => h.id)).toEqual(before.slice(7, 14));
    const objects = store.objects.size;
    const g = await ix.gc({ keep: 1, graceMs: -1 });
    expect(g.deleted).toBeGreaterThan(0);
    expect(store.objects.size).toBe(objects - g.deleted);
    expect((await ix.search({ limit: 200 })).hits.map((h) => h.id)).toEqual(before);
  });

  it('rewrites a segment whose deleted share passes the ratio', async () => {
    const ix = make();
    const docs = [...jobs({ seed: 4, count: 100 })];
    await ix.upsert(docs);
    await ix.remove(docs.slice(0, 40).map((d) => d.id));
    const r = await ix.compact({ deleteRatio: 0.3 });
    expect(r.merged).toHaveLength(1);
    const m = await ix.manifest(true);
    expect(m.segments[0]!.docs).toBe(60);
    expect(m.segments[0]!.deleted).toBe(0);
    expect(await ix.count()).toBe(60);
  });

  it('rejects oversized write batches', async () => {
    const ix = new SegmentsIndex<Job>({ store: memoryStore(), name: 'x', schema: jobSchema as never, maxWriteDocs: 5 });
    await expect(ix.upsert([...jobs({ seed: 5, count: 6 })])).rejects.toThrow(/offline/);
  });
});

describe('segments export', () => {
  it('pages every live document once, in stamp order, resumable', async () => {
    const ix = make();
    const docs = [...jobs({ seed: 6, count: 250 })];
    await ix.upsert(docs.slice(0, 120));
    await ix.upsert(docs.slice(120));
    await ix.remove(['j6-3', 'j6-200']);
    const seen: string[] = [];
    let from: number | null = 0;
    while (from !== null) {
      const p: { docs: Job[]; next: number | null } = await ix.exportPage(from, 37);
      seen.push(...p.docs.map((d) => d.id));
      from = p.next;
    }
    expect(seen).toEqual(docs.map((d) => d.id).filter((id) => id !== 'j6-3' && id !== 'j6-200'));
  });
});
