import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { SearchResponse } from '@edge-search/core';
import { SearchShard } from '../src/shard.js';

describe('Durable Object shard', () => {
  it('runs FTS5 inside the object and reports rows read', async () => {
    const ns = (env as unknown as { SHARDS: DurableObjectNamespace<SearchShard> }).SHARDS;
    const stub = ns.get(ns.idFromName('probe'));
    const spec = {
      name: 'probe',
      schema: { id: 'id', fields: { title: { weight: 2 }, body: {} }, filterable: ['kind'], facets: ['kind'] },
    };
    await stub.upsert(
      spec,
      Array.from({ length: 50 }, (_, i) => ({
        id: `d${i}`,
        title: `item ${i} engineer`,
        body: 'text',
        kind: i % 2 ? 'odd' : 'even',
      })),
    );
    const r = (await stub.search(spec, { q: 'engineer', facets: ['kind'], limit: 5 })) as unknown as SearchResponse;
    expect(r.total).toBe(50);
    expect(r.facets.kind).toEqual({ even: 25, odd: 25 });
    expect(r.meta?.rowsRead).toBeGreaterThan(0);
    const page = (await stub.exportPage(spec, 0, 20)) as unknown as { docs: unknown[]; next: number | null };
    expect(page.docs).toHaveLength(20);
    expect(page.next).not.toBeNull();
  });
});

describe('service-binding RPC', () => {
  it('searches and writes through the SearchService entrypoint', async () => {
    const search = (
      env as unknown as { SEARCH: { upsert: Function; search: Function; count: Function; get: Function } }
    ).SEARCH;
    await search.upsert('sharded', [
      { id: 'rpc-1', name: 'Rpc Tool', title: 'remote procedure', tags: [], description: '', category: 'x', rank: 9 },
    ]);
    const r = (await search.search('sharded', { q: 'remote procedure' })) as SearchResponse;
    expect(r.hits.map((h) => h.id)).toEqual(['rpc-1']);
    expect(((await search.get('sharded', ['rpc-1'])) as Array<{ name: string }>)[0]?.name).toBe('Rpc Tool');
    let err: unknown;
    try {
      await search.search('missing', {});
    } catch (e) {
      err = e;
    }
    expect(String(err)).toMatch(/no index/);
  });
});
