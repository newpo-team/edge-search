import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { SearchResponse } from '@edge-search/core';
import { SearchShard } from '../src/shard.js';

describe('Durable Object shard', () => {
  it('runs FTS5 inside the object and reports rows read', async () => {
    const ns = (env as unknown as { SHARDS: DurableObjectNamespace<SearchShard> }).SHARDS;
    const stub = ns.get(ns.idFromName('probe'));
    const spec = { name: 'probe', schema: { id: 'id', fields: { title: { weight: 2 }, body: {} }, filterable: ['kind'], facets: ['kind'] } };
    await stub.upsert(spec, Array.from({ length: 50 }, (_, i) => ({ id: `d${i}`, title: `item ${i} engineer`, body: 'text', kind: i % 2 ? 'odd' : 'even' })));
    const r = (await stub.search(spec, { q: 'engineer', facets: ['kind'], limit: 5 })) as unknown as SearchResponse;
    expect(r.total).toBe(50);
    expect(r.facets.kind).toEqual({ even: 25, odd: 25 });
    expect(r.meta?.rowsRead).toBeGreaterThan(0);
    const page = (await stub.exportPage(spec, 0, 20)) as unknown as { docs: unknown[]; next: number | null };
    expect(page.docs).toHaveLength(20);
    expect(page.next).not.toBeNull();
  });
});
