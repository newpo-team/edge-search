import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { compareSearches, DualWriteIndex, type SearchSchema } from '@edge-search/core';
import { runContract, type Product } from '@edge-search/core/testing';
import { moveChunk, sampleCheck, SqliteIndex, type MoveCursor, type MovePair } from '../src/index.js';
import { nodeDriver } from '../src/node.js';

type Post = { id: string; title: string; kind: string; n: number };
const schema: SearchSchema<Post> = {
  id: 'id',
  fields: { title: {} },
  filterable: ['kind'],
  facets: ['kind'],
  sortable: ['n'],
};
const open = (db = new DatabaseSync(':memory:'), name = 'm') =>
  Object.assign(new SqliteIndex<Post>({ driver: nodeDriver(db), name, schema }), { db });
const post = (i: number, extra = ''): Post => ({
  id: `p${i}`,
  title: `post number ${i}${i % 5 === 0 ? ' red' : ''}${extra}`,
  kind: `k${i % 4}`,
  n: i,
});
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, k) => a + k);

/** Runs a job to the end, one small chunk per call (as an HTTP caller or a queue would). */
async function run(pair: MovePair<Post>, op: 'copy' | 'reconcile' | 'verify', pageSize = 7): Promise<MoveCursor> {
  let c: MoveCursor | typeof op = op;
  let calls = 0;
  for (;;) {
    c = await moveChunk(pair, c, { pageSize, maxPages: 2 });
    calls++;
    expect(JSON.parse(JSON.stringify(c))).toEqual(c); // the cursor is plain JSON
    if (c.done) break;
  }
  expect(calls).toBeGreaterThan(1);
  return c;
}
const ids = async (ix: SqliteIndex<Post>) => {
  const out: string[] = [];
  for await (const page of ix.export(13)) out.push(...page.map((d) => d.id));
  return out;
};

describe('sqlite export by position', () => {
  it('pages rows in rowid order and resumes after a position', async () => {
    const ix = open();
    await ix.upsert(range(1, 50).map((i) => post(i)));
    await ix.remove(range(10, 30).map((i) => `p${i}`));
    const pages = [];
    for await (const p of ix.exportPages({ pageSize: 8 })) pages.push(p);
    expect(pages.flatMap((p) => p.rows.map((r) => r.id))).toEqual(
      range(1, 50)
        .filter((i) => i < 10 || i > 30)
        .map((i) => `p${i}`),
    );
    // resume behind the second page
    const rest: string[] = [];
    for await (const d of ix.export({ after: pages[1]!.after, pageSize: 5 })) rest.push(...d.map((x) => x.id));
    expect(rest).toEqual(pages.slice(2).flatMap((p) => p.rows.map((r) => r.id)));
    expect(typeof pages[0]!.rows[0]!.body).toBe('string');
    const got = await ix.getRows(['p40', 'nope', 'p1']);
    expect(got.rows.map((r) => r.id)).toEqual(['p40', 'p1']);
    const s = await ix.sampleRows(10, () => 0.5);
    expect(s.rows).toHaveLength(1); // the same position ten times
  });
});

describe('moving a shard', () => {
  it('copies in source order, resumable, then reconciles what changed during the copy and verifies', async () => {
    const source = open();
    await source.upsert(range(1, 120).map((i) => post(i)));
    await source.remove(
      range(1, 120)
        .filter((i) => i % 3 === 0)
        .map((i) => `p${i}`),
    ); // gaps in the rowids
    const target = open(new DatabaseSync(':memory:'));
    const dual = new DualWriteIndex<Post>({ old: source, new: target, mode: 'off' });
    const pair = { source, target };

    // copy, with a write to the old side between two chunks (mode off: the target doesn't see it)
    let c = await moveChunk(pair, 'copy', { pageSize: 10, maxPages: 2 });
    expect(c.done).toBe(false);
    expect(c.totals.written).toBe(20);
    await dual.upsert([post(2, ' edited before dual')]); // already copied: the target keeps the old body
    await dual.remove(['p4']); // already copied
    while (!c.done) c = await moveChunk(pair, c, { pageSize: 10, maxPages: 3 });
    expect(c.totals.sourceDocs).toBe(80); // p4 was counted before it was removed
    expect(await ids(target)).toEqual(await ids(source).then((x) => [...x.slice(0, 2), 'p4', ...x.slice(2)]));

    // dual writes on: later writes land on both
    dual.setMode('dual');
    await dual.upsert([post(500), post(7, ' edited in dual')]);
    await dual.remove(['p8']);
    expect((await target.get(['p500'])).length).toBe(1);

    const before = await run(pair, 'verify');
    expect(before.ok).toBe(false);
    expect(before.totals).toMatchObject({ missing: 0, changed: 1, extra: 1 }); // p2 edited, p4 removed before dual
    expect(before.totals.samples.sort()).toEqual(['p2', 'p4']);
    expect(before.totals.sourceDigest).not.toBe(before.totals.targetDigest);

    const rec = await run(pair, 'reconcile');
    expect(rec.totals).toMatchObject({ changed: 1, extra: 1, written: 1, removed: 1 });
    const after = await run(pair, 'verify');
    expect(after.ok).toBe(true);
    expect(after.totals.sourceDigest).toBe(after.totals.targetDigest);
    expect(after.targetCount).toBe(await source.count());
    // order kept: target rowids follow the source's, so "newest" is the same on both
    expect(await ids(target)).toEqual(await ids(source));

    // the same searches on both: exact totals, ids and facets agree
    const cmp = await compareSearches(source, target, [
      { q: 'red', facets: ['kind'] },
      { q: '', sort: [{ field: 'n', dir: 'desc' }], limit: 5 },
      { q: 'post', filters: { kind: 'k1' } },
    ]);
    expect(cmp.ok).toBe(true);

    // switch: reads and writes on the new side only
    dual.setMode('new');
    await dual.upsert([post(501)]);
    expect((await source.get(['p501'])).length).toBe(0);
    expect(await dual.count()).toBe(await target.count());
  });

  it('detects a corrupted or missing target row in verify and a sample check', async () => {
    const source = open();
    await source.upsert(range(1, 40).map((i) => post(i)));
    const target = open(new DatabaseSync(':memory:'));
    const pair = { source, target };
    await run(pair, 'copy');
    expect((await sampleCheck(pair, 20)).ok).toBe(true);
    target.db.exec(`UPDATE m_docs SET body = json_set(body, '$.title', 'tampered') WHERE id = 'p5'`);
    await target.remove(['p6']);
    const v = await run(pair, 'verify');
    expect(v.ok).toBe(false);
    expect(v.totals).toMatchObject({ missing: 1, changed: 1, extra: 0 });
    let k = 0;
    const ordered = () => (k++ % 40) / 40; // every position once
    const s = await sampleCheck(pair, 40, ordered);
    expect(s.ok).toBe(false);
    expect(s.changed).toContain('p5');
    expect(s.missing).toContain('p6');
  });

  it('refuses schemas whose stored bodies lack indexed fields', async () => {
    const db = new DatabaseSync(':memory:');
    const thin = new SqliteIndex<Post>({ driver: nodeDriver(db), name: 't', schema: { ...schema, stored: ['kind'] } });
    expect(thin.copyable()).toBe(false);
    await expect(moveChunk({ source: thin, target: open() }, 'copy')).rejects.toThrow(/stored/);
  });
});

describe('DualWriteIndex', () => {
  it('writes the read side first and handles a failing secondary as configured', async () => {
    const a = open();
    const b = open(new DatabaseSync(':memory:'));
    const failing = Object.assign(Object.create(b) as SqliteIndex<Post>, {
      upsert: async () => {
        throw new Error('secondary down');
      },
    });
    const strict = new DualWriteIndex<Post>({ old: a, new: failing, mode: 'dual' });
    await expect(strict.upsert([post(1)])).rejects.toThrow('secondary down');
    expect(await a.count()).toBe(1); // the read side was written first
    const errors: string[] = [];
    const lenient = new DualWriteIndex<Post>({
      old: a,
      new: failing,
      mode: 'dual',
      onSecondaryError: (e, op) => errors.push(`${op}: ${(e as Error).message}`),
    });
    await lenient.upsert([post(2)]);
    expect(errors).toEqual(['upsert: secondary down']);
    const readNew = new DualWriteIndex<Post>({ old: a, new: b, mode: 'dual', readFrom: 'new' });
    await readNew.upsert([post(3)]);
    expect(await readNew.count()).toBe(1);
    expect(await a.count()).toBe(3);
    expect(readNew.reader).toBe(b);
    expect(() => readNew.setMode('sideways' as never)).toThrow(/mode/);
  });
});

// The wrapper behaves like any index in every mode: writes land on both sides, reads come from the chosen one.
for (const [mode, readFrom] of [
  ['dual', 'old'],
  ['dual', 'new'],
  ['new', 'old'],
] as const) {
  runContract(`DualWriteIndex ${mode} (reads ${mode === 'new' ? 'new' : readFrom})`, async (s, docs) => {
    const side = (n: string) =>
      new SqliteIndex<Product>({ driver: nodeDriver(new DatabaseSync(':memory:')), name: n, schema: s });
    const ix = new DualWriteIndex<Product>({ old: side('a'), new: side('b'), mode, readFrom });
    await ix.upsert(docs);
    return ix;
  });
}
