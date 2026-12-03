import { env, SELF } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import type { SearchResponse } from '@edge-search/core';
import { products } from '@edge-search/core/testing';

const admin = { authorization: 'Bearer admin-key-1', 'content-type': 'application/json' };
const reader = { authorization: 'Bearer search-key' };
const call = (path: string, init: RequestInit = {}) => SELF.fetch(`https://search.test${path}`, init);
const post = (path: string, body: unknown, headers: Record<string, string> = admin) =>
  call(path, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
type Hybrid = SearchResponse & { meta: { hybrid: { mode: string; spaces: Record<string, { hits: number }> } } };
const rpc = (
  env as unknown as {
    SEARCH: { backfillVectors(...a: unknown[]): Promise<any>; vectorStatus(...a: unknown[]): Promise<any> };
  }
).SEARCH;

describe('hybrid index (worker)', () => {
  beforeAll(async () => {
    const docs = products.map((p, i) => ({ ...p, ...(i < 2 ? { imageVector: [i, 1, 0, 0] } : {}) }));
    const r = await post('/v1/indexes/hybrid/documents', docs);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ count: 6, vectors: { text: { upserted: 6 }, image: { upserted: 2 } } });
  });

  it('searches hybrid with POST and GET, keyword with hybrid=0', async () => {
    const p = (await (
      await post('/v1/indexes/hybrid/search', { q: 'avatar videos', hybrid: { explain: true } }, reader)
    ).json()) as Hybrid;
    expect(p.hits.length).toBeGreaterThan(0);
    expect(p.meta.hybrid.mode).toBe('hybrid');
    expect(p.meta.hybrid.spaces.text!.hits).toBeGreaterThan(0);
    const g = (await (
      await call('/v1/indexes/hybrid/search?q=avatar&weights=keyword:2,text:1&explain=1', { headers: reader })
    ).json()) as Hybrid;
    expect(g.meta.hybrid.mode).toBe('hybrid');
    const k = (await (await call('/v1/indexes/hybrid/search?q=avatar&hybrid=0', { headers: reader })).json()) as Hybrid;
    expect(k.meta.hybrid.mode).toBe('keyword');
    expect(k.total).toBe(4);
  });

  it('takes supplied query vectors and supplied document vectors (NDJSON stream)', async () => {
    const lines = [
      { id: 'runway', values: [0, 0, 1, 0] },
      { id: 'ghost', values: [0, 0, 1, 0] },
    ]
      .map((l) => JSON.stringify(l))
      .join('\n');
    const w = await call('/v1/indexes/hybrid/vectors?space=image', {
      method: 'POST',
      headers: { ...admin, 'content-type': 'application/x-ndjson' },
      body: lines,
    });
    expect(await w.json()).toMatchObject({ upserted: 1, missing: 1, missingIds: ['ghost'] });
    const r = (await (
      await post(
        '/v1/indexes/hybrid/search',
        { q: 'zzz', hybrid: { mode: 'vector', vectors: { image: [0, 0, 1, 0] }, weights: { text: 0 } } },
        reader,
      )
    ).json()) as Hybrid;
    expect(r.hits[0]!.id).toBe('runway');
  });

  it('backfills in resumable chunks across shards', async () => {
    let cursor: unknown = null;
    let docs = 0;
    let calls = 0;
    do {
      const r = (await (
        await post('/v1/indexes/hybrid/vectors/backfill', { cursor, maxDocs: 2, pageSize: 2 })
      ).json()) as {
        docs: number;
        next: unknown;
      };
      docs += r.docs;
      cursor = r.next;
      calls++;
    } while (cursor && calls < 20);
    expect(docs).toBe(6);
    const rr = await rpc.backfillVectors('hybrid', { maxDocs: 100 });
    expect(rr).toMatchObject({ docs: 6, next: null });
  });

  it('removes from both sides, reports status, and refuses vector routes on keyword indexes', async () => {
    const before = (await (await call('/v1/indexes/hybrid/vectors/status', { headers: admin })).json()) as Record<
      string,
      { vectorCount: number }
    >;
    expect(before.text!.vectorCount).toBe(6);
    const d = await post('/v1/indexes/hybrid/documents/delete', { ids: ['kling'] });
    expect(await d.json()).toMatchObject({ count: 1, vectors: { text: { deleted: 1 } } });
    const after = await rpc.vectorStatus('hybrid');
    expect(after.text.vectorCount).toBe(5);
    expect((await post('/v1/indexes/products/vectors/backfill', {})).status).toBe(400);
  });
});
