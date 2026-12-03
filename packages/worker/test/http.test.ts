import { env, SELF } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { gzip, type SearchResponse } from '@edge-search/core';
import { products } from '@edge-search/core/testing';

const E = env as unknown as { DATA: R2Bucket };
const admin = { authorization: 'Bearer admin-key-2', 'content-type': 'application/json' };
const reader = { authorization: 'Bearer search-key' };
const call = (path: string, init: RequestInit = {}) => SELF.fetch(`https://search.test${path}`, init);
const post = (path: string, body: unknown, headers: Record<string, string> = admin) =>
  call(path, { method: 'POST', headers, body: JSON.stringify(body) });

describe('HTTP API', () => {
  beforeAll(async () => {
    for (const ix of ['products', 'sharded', 'objects']) {
      const r = await post(`/v1/indexes/${ix}/documents`, products);
      expect(r.status).toBe(200);
    }
  });

  it('health is public; everything else needs a key', async () => {
    expect((await call('/health')).status).toBe(200);
    expect((await call('/v1/indexes/products/search?q=video')).status).toBe(401);
    expect(
      (await call('/v1/indexes/products/search?q=video', { headers: { authorization: 'Bearer wrong' } })).status,
    ).toBe(401);
    const w = await post('/v1/indexes/products/documents', products, { ...reader, 'content-type': 'application/json' });
    expect(w.status).toBe(403);
    expect((await call('/v1/indexes/nope/search', { headers: reader })).status).toBe(404);
  });

  it('searches with GET and POST on every backend', async () => {
    for (const ix of ['products', 'sharded', 'objects']) {
      const g = (await (
        await call(`/v1/indexes/${ix}/search?q=avatar&facets=category&limit=2`, { headers: reader })
      ).json()) as SearchResponse;
      expect(g.total).toBe(4);
      expect(g.hits).toHaveLength(2);
      expect(g.facets.category).toEqual({ generator: 3, editor: 1 });
      const p = (await (
        await post(
          `/v1/indexes/${ix}/search`,
          { q: 'video', filters: { category: 'editor' } },
          { ...reader, 'content-type': 'application/json' },
        )
      ).json()) as SearchResponse;
      expect(p.hits.map((h) => h.id)).toEqual(['descript']);
    }
  });

  it('parses query-string options and reports D1 rows read', async () => {
    const r = (await (
      await call(
        '/v1/indexes/products/search?q=video&sort=rank:desc&fields=name&filters={"tags":{"any":["Editing"]}}',
        { headers: reader },
      )
    ).json()) as SearchResponse;
    expect(r.hits.map((h) => h.doc)).toEqual([{ name: 'Descript' }, { name: 'Runway' }]);
    expect(r.meta?.rowsRead).toBeGreaterThan(0);
    const bad = await call('/v1/indexes/products/search?filters={oops', { headers: reader });
    expect(bad.status).toBe(400);
    const notSortable = (await (
      await call('/v1/indexes/products/search?sort=description', { headers: reader })
    ).json()) as { error: { code: string } };
    expect(notSortable.error.code).toBe('not_sortable');
  });

  it('parses disjunctive facets from the query string', async () => {
    for (const d of ['1', 'category']) {
      const r = (await (
        await call(`/v1/indexes/sharded/search?facets=category&filters={"category":"editor"}&disjunctiveFacets=${d}`, {
          headers: reader,
        })
      ).json()) as SearchResponse;
      expect(r.hits.map((h) => h.id)).toEqual(['descript']);
      expect(r.facets.category).toEqual({ generator: 5, editor: 1 });
    }
  });

  it('parses collapse from the query string', async () => {
    const r = (await (
      await call('/v1/indexes/products/search?q=video&collapse=category&sort=rank', { headers: reader })
    ).json()) as SearchResponse;
    expect(r.hits.map((h) => [h.id, h.group])).toEqual([
      ['heygen', { value: 'generator', count: 4 }],
      ['descript', { value: 'editor', count: 1 }],
    ]);
    expect(r.collapseExact).toBe(true);
    const bad = await call('/v1/indexes/products/search?collapse=category&collapseDepth=0', { headers: reader });
    expect(bad.status).toBe(400);
  });

  it('parses near, distance sort and boost switches from the query string', async () => {
    const r = (await (
      await call('/v1/indexes/products/search?near=40.7128,-74.006,50&sort=_distance&boost=0', { headers: reader })
    ).json()) as SearchResponse;
    expect(r.hits.map((h) => h.id)).toEqual(['runway', 'avatar-studio']);
    expect(r.hits[1]?.distanceKm).toBeGreaterThan(5);
    expect((await call('/v1/indexes/products/search?near=1,2', { headers: reader })).status).toBe(400);
  });

  it('gets, deletes and reports stats', async () => {
    const d = (await (await call('/v1/indexes/sharded/documents/heygen', { headers: reader })).json()) as {
      name: string;
    };
    expect(d.name).toBe('HeyGen');
    const del = (await (await post('/v1/indexes/sharded/documents/delete', { ids: ['heygen'] })).json()) as {
      count: number;
    };
    expect(del.count).toBe(1);
    expect((await call('/v1/indexes/sharded/documents/heygen', { headers: reader })).status).toBe(404);
    const stats = (await (await call('/v1/indexes/sharded/stats', { headers: admin })).json()) as {
      docs: number;
      shards: unknown[];
    };
    expect(stats.docs).toBe(5);
    expect(stats.shards).toHaveLength(2);
    const m = await post('/v1/indexes/objects/maintenance', { terms: true, facets: true });
    expect(m.status).toBe(200);
  });

  it('ingests NDJSON(.gz) staged in R2 and exports back to R2', async () => {
    const lines = Array.from({ length: 300 }, (_, i) => JSON.stringify({ ...products[i % 6]!, id: `bulk-${i}` })).join(
      '\n',
    );
    await E.DATA.put('staging/batch-1.ndjson.gz', await gzip(lines));
    await E.DATA.put('staging/batch-2.ndjson', JSON.stringify({ ...products[0]!, id: 'bulk-x' }) + '\n');
    const r = (await (await post('/v1/indexes/objects/ingest', { prefix: 'staging/' })).json()) as {
      ingested: number;
      objects: number;
    };
    expect(r).toMatchObject({ ingested: 301, objects: 2 });
    const count = (await (await call('/v1/indexes/objects/stats', { headers: admin })).json()) as { docs: number };
    expect(count.docs).toBe(307);
    const ex = (await (await post('/v1/indexes/objects/export', { prefix: 'backup/objects' })).json()) as {
      docs: number;
      keys: string[];
    };
    expect(ex.docs).toBe(307);
    expect(ex.keys).toHaveLength(2);
    expect(await E.DATA.head('backup/objects/manifest.json')).not.toBeNull();
  });

  it('serves a memory index from an R2 snapshot built from NDJSON sources', async () => {
    await E.DATA.put('sources/catalog/part-1.ndjson', products.map((p) => JSON.stringify(p)).join('\n'));
    const snap = (await (await post('/v1/indexes/catalog/snapshot', {})).json()) as { version: string; docs: number };
    expect(snap.docs).toBe(6);
    const r = (await (await call('/v1/indexes/catalog/search?q=synthsia')).json()) as SearchResponse;
    expect(r.hits[0]?.id).toBe('synthesia');
    expect(r.version).toBe(snap.version);
    const listed = await E.DATA.list({ prefix: 'catalog/' });
    expect(listed.objects.map((o) => o.key)).toContain(`catalog/${snap.version}/memory.json.gz`);
    const ro = await post('/v1/indexes/catalog/documents', products);
    expect(ro.status).toBe(405);
  });
});
