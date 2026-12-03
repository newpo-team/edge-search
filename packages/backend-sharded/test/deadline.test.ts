// A slow or failing shard must not fail a search (unless strict): partial results with per-shard status, on first
// pages and on cursor pages alike; a transient failure is retried once within the deadline.
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { SearchRequest, SearchResponse } from '@edge-search/core';
import { SqliteIndex } from '@edge-search/sqlite';
import { nodeDriver } from '@edge-search/sqlite/node';
import { jobs, jobSchema, type Job } from '../../../bench/generator/jobs.ts';
import { ShardedIndex, type Shard } from '../src/index.js';

const docs = [...jobs({ seed: 7, count: 3000 })];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Two sqlite shards; shard 0's searches go through `gate` (delay / fail on chosen calls). */
async function setup(gate: (call: number, req: SearchRequest) => Promise<void>) {
  const parts = [0, 1].map(
    () => new SqliteIndex<Job>({ driver: nodeDriver(new DatabaseSync(':memory:')), name: 'j', schema: jobSchema }),
  );
  let calls = 0;
  const slow: Shard<Job> = {
    upsert: (d) => parts[0]!.upsert(d),
    remove: (i) => parts[0]!.remove(i),
    get: (i) => parts[0]!.get(i),
    count: () => parts[0]!.count(),
    search: async (r) => {
      await gate(++calls, r ?? {});
      return parts[0]!.search(r);
    },
  };
  const loader = new ShardedIndex<Job>({ name: 'j', schema: jobSchema, shards: [parts[0]!, parts[1]!] });
  await loader.upsert(docs);
  return { slow, parts };
}

describe('sharded deadline', () => {
  it('returns partial results when a shard is slow on a cursor page', async () => {
    const { slow, parts } = await setup(async (call) => {
      if (call === 2) await sleep(400);
    });
    const ix = new ShardedIndex<Job>({ name: 'j', schema: jobSchema, shards: [slow, parts[1]!], timeoutMs: 100 });
    const req = { q: 'engineer', limit: 20, prefix: false };
    const p1 = await ix.search(req);
    expect(p1.partial).toBeUndefined();
    const p2 = await ix.search({ ...req, cursor: p1.cursor! });
    expect(p2.partial).toBe(true);
    expect(p2.meta?.shards?.[0]).toMatchObject({ ok: false, timedOut: true });
    expect(p2.hits.length).toBe(20);
    expect(p2.cursor).toBeTruthy();
    // the next page resumes the slow shard where it stopped: nothing is lost
    const seen = new Set([...p1.hits, ...p2.hits].map((h) => h.id));
    let r: SearchResponse<Job> = p2;
    while (r.cursor) {
      r = await ix.search({ ...req, cursor: r.cursor });
      for (const h of r.hits) seen.add(h.id);
    }
    expect(seen.size).toBe(p1.total);
  });

  it('retries a fast transient failure once, within the deadline', async () => {
    const { slow, parts } = await setup(async (call) => {
      if (call === 1) throw new Error('D1_ERROR: D1 DB is overloaded. Too many resources consumed.');
    });
    const ix = new ShardedIndex<Job>({ name: 'j', schema: jobSchema, shards: [slow, parts[1]!], timeoutMs: 1000 });
    const r = await ix.search({ q: 'nurse', limit: 10 });
    expect(r.partial).toBeUndefined();
    expect(r.meta?.shards?.[0]).toMatchObject({ ok: true, retried: true });
    // per-shard cost and timing from the shards' own meta
    for (const st of r.meta!.shards!) {
      expect(st.took).toBeGreaterThanOrEqual(0);
      expect(st.rowsRead).toBeGreaterThan(0);
      expect(st.roundTrips).toBeGreaterThan(0);
    }
  });

  it('does not retry past the deadline, and throws only when strict or when every shard failed', async () => {
    const failing: Shard<Job> = {
      upsert: async () => ({ count: 0 }),
      remove: async () => ({ count: 0 }),
      get: async () => [],
      count: async () => 0,
      search: () => sleep(30).then(() => Promise.reject(new Error('network connection lost'))),
    };
    const { parts } = await setup(async () => {});
    const ok = new ShardedIndex<Job>({ name: 'j', schema: jobSchema, shards: [failing, parts[1]!], timeoutMs: 50 });
    const r = await ok.search({ q: 'nurse' });
    expect(r.partial).toBe(true);
    expect(r.meta?.shards?.[0]).toMatchObject({ ok: false });
    const strict = new ShardedIndex<Job>({
      name: 'j',
      schema: jobSchema,
      shards: [failing, parts[1]!],
      allowPartial: false,
    });
    await expect(strict.search({ q: 'nurse' })).rejects.toThrow(/shard 0 failed/);
    const none = new ShardedIndex<Job>({ name: 'j', schema: jobSchema, shards: [failing, failing], timeoutMs: 200 });
    await expect(none.search({ q: 'nurse' })).rejects.toThrow(/every shard failed/);
  });
});
