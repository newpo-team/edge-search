import { beforeEach, describe, expect, it } from 'vitest';
import { runContract } from '@edge-search/core/testing';
import { MemoryIndex } from '@edge-search/memory';
import type { SearchSchema } from '@edge-search/core';
import {
  cachedEmbedder,
  clearQueryCache,
  hashEmbedder,
  HybridIndex,
  MemoryVectorStore,
  type HybridSearchRequest,
  type SpaceMeta,
  type VectorStore,
} from '../src/index.js';

// The hybrid index must behave exactly like its keyword index when it runs as a keyword search.
runContract('hybrid (keyword mode)', async (s, docs) => {
  const ix = new HybridIndex({
    keyword: new MemoryIndex('test', s, '1'),
    spaces: [{ name: 'text', store: new MemoryVectorStore({ dimensions: 64 }), embedder: hashEmbedder() }],
    defaultMode: 'keyword',
  });
  await ix.upsert(docs);
  return ix;
});

type Clip = {
  id: string;
  ownerId: string;
  videoId: string;
  caption: string;
  transcript: string;
  tags: string[];
  shotType: string;
  duration: number;
  visual?: number[];
};

const schema: SearchSchema<Clip> = {
  id: 'id',
  fields: { caption: { weight: 3 }, transcript: { weight: 1 }, tags: { weight: 2 } },
  filterable: ['ownerId', 'videoId', 'tags', 'shotType'],
  facets: ['tags', 'shotType'],
  sortable: ['duration'],
};

/** A unit vector along axis i (+ a little of axis j): exact control of the vector side. */
const axis = (i: number, j = -1, w = 0.3, dims = 8) => {
  const v = new Array<number>(dims).fill(0);
  v[i] = 1;
  if (j >= 0) v[j] = w;
  return v;
};

const clips: Clip[] = [
  { id: 'c1', ownerId: 'u1', videoId: 'v1', caption: 'Golden retriever catches a frisbee in the park', transcript: 'good boy, go get it', tags: ['dog', 'park'], shotType: 'wide', duration: 6, visual: axis(0) },
  { id: 'c2', ownerId: 'u1', videoId: 'v1', caption: 'Puppy fetching a flying disc on the grass', transcript: 'throw it again', tags: ['dog'], shotType: 'close', duration: 4, visual: axis(0, 1) },
  { id: 'c3', ownerId: 'u1', videoId: 'v2', caption: 'Chef slices onions on a cutting board', transcript: 'first we dice the onions', tags: ['cooking'], shotType: 'close', duration: 12, visual: axis(2) },
  { id: 'c4', ownerId: 'u1', videoId: 'v2', caption: 'Sunset over the ocean, waves rolling in', transcript: '', tags: ['nature'], shotType: 'wide', duration: 20, visual: axis(3) },
  { id: 'c5', ownerId: 'u2', videoId: 'v9', caption: 'Golden retriever catches a frisbee at the beach', transcript: 'nice catch', tags: ['dog', 'beach'], shotType: 'wide', duration: 5, visual: axis(0) },
  { id: 'c6', ownerId: 'u1', videoId: 'v3', caption: 'Interview with the founder in the office', transcript: 'we started the company in a garage', tags: ['interview'], shotType: 'medium', duration: 45, visual: axis(4) },
]; // prettier-ignore

function make(
  o: { tenantMode?: 'filter' | 'namespace'; async?: boolean; batch?: number; textStore?: VectorStore } = {},
) {
  const keyword = new MemoryIndex<Clip>('clips', schema, '1');
  const text = new MemoryVectorStore({
    dimensions: 64,
    async: o.async,
    metadataIndexes:
      o.tenantMode === 'namespace'
        ? { videoId: 'string', duration: 'number', shotType: 'string' }
        : { ownerId: 'string', videoId: 'string', duration: 'number', shotType: 'string' },
  });
  const visual = new MemoryVectorStore({ dimensions: 8, async: o.async });
  const embedder = hashEmbedder();
  const ix = new HybridIndex<Clip>({
    keyword,
    spaces: [
      {
        name: 'text',
        store: o.textStore ?? text,
        embedder: cachedEmbedder(embedder),
        embed: ['caption', 'transcript'],
      },
      { name: 'visual', store: visual, vectorField: 'visual', dimensions: 8 },
    ],
    tenant: { field: 'ownerId', mode: o.tenantMode },
    metadata: { videoId: 'string', duration: 'number', shotType: 'string' },
    vectorBatch: o.batch,
  });
  return { ix, keyword, text, visual, embedder };
}

const u1 = { ownerId: 'u1' };
const ids = (r: { hits: { id: string }[] }) => r.hits.map((h) => h.id);
const spaceMeta = (r: { meta?: Record<string, unknown> }, s: string) =>
  (r.meta!.hybrid as { spaces: Record<string, SpaceMeta> }).spaces[s]!;

beforeEach(() => clearQueryCache());

describe('writes', () => {
  it('writes the keyword index and every space; supplied vectors are not stored as fields', async () => {
    const { ix, keyword, text, visual, embedder } = make();
    const r = await ix.upsert(clips);
    expect(r.count).toBe(6);
    expect(r.vectors.text).toMatchObject({ upserted: 6, embedded: 6, deleted: 0 });
    expect(r.vectors.visual).toMatchObject({ upserted: 6, embedded: 0 });
    expect(text.vectors.size).toBe(6);
    expect(visual.vectors.size).toBe(6);
    expect(embedder.calls).toBe(1);
    const [stored] = await keyword.get(['c1']);
    expect(stored).not.toHaveProperty('visual');
    expect(text.vectors.get('c1')!.metadata).toEqual({ ownerId: 'u1', videoId: 'v1', duration: 6, shotType: 'wide' });
  });

  it('namespace tenancy puts the tenant in the namespace, not the metadata', async () => {
    const { ix, text } = make({ tenantMode: 'namespace' });
    await ix.upsert(clips);
    expect(text.vectors.get('c5')!.namespace).toBe('u2');
    expect(text.vectors.get('c5')!.metadata).not.toHaveProperty('ownerId');
  });

  it('batches vector writes within the limit', async () => {
    const { ix, text } = make({ batch: 4 });
    const many = Array.from({ length: 10 }, (_, i) => ({ ...clips[0]!, id: `x${i}`, visual: undefined }));
    const r = await ix.upsert(many);
    expect(r.vectors.text!.upserted).toBe(10);
    expect(text.calls.upsert).toBe(3);
    expect(r.vectors.text!.mutationIds).toHaveLength(3);
  });

  it('is idempotent and last-wins within a call', async () => {
    const { ix, text } = make();
    await ix.upsert(clips);
    await ix.upsert([...clips, { ...clips[0]!, caption: 'Changed caption' }]);
    expect(await ix.count()).toBe(6);
    expect(text.vectors.size).toBe(6);
    expect((await ix.get(['c1']))[0]!.caption).toBe('Changed caption');
  });

  it('deletes the text vector when the text becomes empty, keeps supplied vectors by default', async () => {
    const { ix, text, visual } = make();
    await ix.upsert(clips);
    const r = await ix.upsert([{ ...clips[0]!, caption: '', transcript: '', visual: undefined }]);
    expect(r.vectors.text!.deleted).toBe(1);
    expect(text.vectors.has('c1')).toBe(false);
    expect(visual.vectors.has('c1')).toBe(true);
  });

  it('remove() deletes from both sides', async () => {
    const { ix, text, visual } = make();
    await ix.upsert(clips);
    const r = await ix.remove(['c1', 'nope']);
    expect(r.count).toBe(1);
    expect(r.vectors.text!.deleted).toBe(2);
    expect(text.vectors.has('c1') || visual.vectors.has('c1')).toBe(false);
  });

  it('rejects wrong dimensions, long ids and missing tenants before writing anything', async () => {
    const { ix, keyword } = make();
    await expect(ix.upsert([{ ...clips[0]!, visual: [1, 2] }])).rejects.toThrow(/expected 8/);
    await expect(ix.upsert([{ ...clips[0]!, id: 'x'.repeat(65) }])).rejects.toThrow(/64 bytes/);
    await expect(ix.upsert([{ ...clips[0]!, ownerId: undefined as unknown as string }])).rejects.toThrow(/tenant/);
    expect(await keyword.count()).toBe(0);
  });

  it('setVectors writes supplied vectors for stored documents only', async () => {
    const { ix, visual } = make();
    await ix.upsert(clips.map((c) => ({ ...c, visual: undefined })));
    expect(visual.vectors.size).toBe(0);
    const r = await ix.setVectors('visual', [
      { id: 'c3', values: axis(2) },
      { id: 'ghost', values: axis(1) },
    ]);
    expect(r).toMatchObject({ upserted: 1, missing: ['ghost'] });
    expect(visual.vectors.get('c3')!.metadata).toMatchObject({ ownerId: 'u1', videoId: 'v2' });
  });

  it('backfill streams pages and writes vectors only', async () => {
    const { keyword, text, visual, embedder } = make();
    const fresh = make();
    await keyword.upsert(clips.map((c) => ({ ...c, visual: undefined })));
    const ix = new HybridIndex<Clip>({
      keyword,
      spaces: [
        { name: 'text', store: text, embedder, embed: ['caption', 'transcript'] },
        { name: 'visual', store: visual, vectorField: 'visual', dimensions: 8 },
      ],
      tenant: { field: 'ownerId' },
      metadata: { videoId: 'string', duration: 'number', shotType: 'string' },
    });
    const all = await keyword.get(clips.map((c) => c.id));
    async function* pages() {
      for (let i = 0; i < all.length; i += 4) yield all.slice(i, i + 4);
    }
    const seen: number[] = [];
    const r = await ix.backfill(pages(), { onPage: (n) => void seen.push(n) });
    expect(r.docs).toBe(6);
    expect(r.vectors.text!.upserted).toBe(6);
    expect(seen).toEqual([4, 6]);
    expect(text.vectors.size).toBe(6);
    expect(visual.vectors.size).toBe(0);
    expect(fresh.text.vectors.size).toBe(0);
  });
});

describe('search', () => {
  let h: ReturnType<typeof make>;
  beforeEach(async () => {
    h = make();
    await h.ix.upsert(clips);
  });

  it('requires exactly one tenant', async () => {
    await expect(h.ix.search({ q: 'dog' })).rejects.toThrow(/ownerId is required/);
    await expect(h.ix.search({ q: 'dog', filters: { ownerId: { any: ['u1', 'u2'] } } })).rejects.toThrow(/tenant/);
    await expect(h.ix.search({ q: 'dog', hybrid: false })).rejects.toThrow(/tenant/);
  });

  it('fuses keyword and vector results and never leaks other tenants', async () => {
    const r = await h.ix.search({ q: 'frisbee', filters: u1, hybrid: { explain: true } });
    expect(ids(r)).toContain('c1');
    expect(ids(r)).not.toContain('c5');
    for (const hit of r.hits) expect((hit.doc as Clip).ownerId).toBe('u1');
    expect(r.hits[0]!.hybrid!.ranks).toMatchObject({ keyword: 1, text: 1 });
    expect(r.meta!.hybrid).toMatchObject({ mode: 'hybrid', approximate: true, cursorStable: false });
    expect(spaceMeta(r, 'text').pushed).toEqual(['ownerId']);
  });

  it('a supplied query vector finds clips with no word in common (bring your own vectors)', async () => {
    const r = await h.ix.search({
      q: 'frisbee',
      filters: u1,
      hybrid: { vectors: { visual: axis(0) }, weights: { text: 0 }, explain: true },
    });
    expect(ids(r).slice(0, 2).sort()).toEqual(['c1', 'c2']);
    const c2 = r.hits.find((x) => x.id === 'c2')!;
    expect(c2.hybrid!.ranks.keyword).toBeUndefined();
    expect((c2.doc as Clip).caption).toMatch(/Puppy/);
    expect(spaceMeta(r, 'visual').supplied).toBe(true);
  });

  it('vector mode uses only the vector spaces and counts facets over the candidates', async () => {
    const r = await h.ix.search({
      filters: u1,
      facets: ['shotType'],
      hybrid: { mode: 'vector', vectors: { visual: axis(2) }, weights: { text: 0 } },
    });
    expect(ids(r)[0]).toBe('c3');
    expect(r.meta!.hybrid).toMatchObject({ mode: 'vector' });
    expect(r.facets.shotType).toBeDefined();
    expect(r.facetsExact).toBe(false);
    expect(r.totalExact).toBe(false);
  });

  it('pushes mirrored filters into the vector query and checks the rest afterwards', async () => {
    const r = await h.ix.search({
      q: 'dog park',
      filters: { ...u1, videoId: 'v1', duration: { lte: 5 }, tags: 'dog' },
      hybrid: { vectors: { visual: axis(0) } },
    });
    expect(ids(r)).toEqual(['c2']);
    expect(spaceMeta(r, 'visual').pushed.sort()).toEqual(['duration', 'ownerId', 'videoId']);
    expect(spaceMeta(r, 'visual').postFiltered).toEqual(['tags']);
  });

  it('drops vector hits whose document is gone or moved to another tenant (stale vector side)', async () => {
    const a = make({ async: true });
    await a.ix.upsert(clips);
    a.text.flush();
    a.visual.flush();
    await a.ix.remove(['c2']); // vector deletes pending
    await a.ix.upsert([{ ...clips[0]!, ownerId: 'u2', visual: undefined }]); // c1 moves to u2; vectors pending
    const r = await a.ix.search({ q: 'disc', filters: u1, hybrid: { vectors: { visual: axis(0) } } });
    expect(ids(r)).not.toContain('c2');
    expect(ids(r)).not.toContain('c1');
    expect(spaceMeta(r, 'visual').dropped).toBeGreaterThanOrEqual(2);
  });

  it('degrades to keyword results when a vector store fails (partial)', async () => {
    const broken: VectorStore = {
      query: async () => {
        throw new Error('vectorize down');
      },
      upsert: async () => ({}),
      deleteByIds: async () => ({}),
    };
    const b = make({ textStore: broken });
    await b.ix.upsert(clips);
    const r = await b.ix.search({ q: 'frisbee', filters: u1 });
    expect(ids(r)).toContain('c1');
    expect(r.partial).toBe(true);
    expect(spaceMeta(r, 'text').error).toMatch(/vectorize down/);
  });

  it('sort, near-less empty queries and hybrid:false run as keyword searches', async () => {
    const sorted = await h.ix.search({ q: 'dog', filters: u1, sort: [{ field: 'duration' }] });
    expect(ids(sorted)).toEqual(['c2', 'c1']);
    expect(sorted.meta!.hybrid).toMatchObject({ mode: 'keyword', reason: 'sort', approximate: false });
    const empty = await h.ix.search({ filters: u1, facets: ['tags'] });
    expect(empty.total).toBe(5);
    expect(empty.meta!.hybrid).toMatchObject({ reason: 'empty query' });
  });

  it('pages through the fused list with page numbers and cursors without repeats', async () => {
    const req: HybridSearchRequest = {
      q: 'the',
      filters: u1,
      limit: 2,
      hybrid: { vectors: { visual: axis(0, 2, 0.5) } },
    };
    const all = ids(await h.ix.search({ ...req, limit: 50 }));
    expect(all.length).toBe(5);
    const walked: string[] = [];
    let cursor: string | undefined;
    do {
      const r = await h.ix.search({ ...req, cursor });
      walked.push(...ids(r));
      cursor = r.cursor ?? undefined;
    } while (cursor);
    expect(walked).toEqual(all);
    const p2 = await h.ix.search({ ...req, page: 2 });
    expect(ids(p2)).toEqual(all.slice(2, 4));
    await expect(h.ix.search({ ...req, q: 'other', cursor: (await h.ix.search(req)).cursor! })).rejects.toThrow(
      /cursor/,
    );
  });

  it('weights change the order; minScore drops weak vector matches', async () => {
    const q: HybridSearchRequest = {
      q: 'onions',
      filters: u1,
      hybrid: { vectors: { visual: axis(0) }, explain: true },
    };
    const kwHeavy = await h.ix.search({ ...q, hybrid: { ...(q.hybrid as object), weights: { keyword: 5, text: 0 } } });
    expect(ids(kwHeavy)[0]).toBe('c3');
    const visHeavy = await h.ix.search({
      ...q,
      hybrid: { ...(q.hybrid as object), weights: { keyword: 0.1, visual: 5, text: 0 } },
    });
    expect(ids(visHeavy)[0]).toBe('c1');
    const strict = await h.ix.search({
      ...q,
      hybrid: { ...(q.hybrid as object), minScore: { visual: 0.99 }, weights: { text: 0 } },
    });
    expect(spaceMeta(strict, 'visual').hits).toBe(1);
  });

  it('scales the keyword weight when the keyword side fell back to partial matches', async () => {
    const r = await h.ix.search({ q: 'frisbee onions', filters: u1, prefix: false });
    expect(r.meta!.hybrid).toMatchObject({ keywordFallback: true, weights: { keyword: 0.25 } });
    const off = await h.ix.search({ q: 'frisbee onions', filters: u1, prefix: false, hybrid: { fallbackWeight: 1 } });
    expect(off.meta!.hybrid).toMatchObject({ weights: { keyword: 1 } });
    const exact = await h.ix.search({ q: 'frisbee', filters: u1 });
    expect(exact.meta!.hybrid).toMatchObject({ weights: { keyword: 1 } });
  });

  it('caches query embeddings per isolate', async () => {
    const before = h.embedder.calls;
    const a = await h.ix.search({ q: 'sunset ocean', filters: u1 });
    const b = await h.ix.search({ q: 'sunset ocean', filters: u1 });
    expect(h.embedder.calls - before).toBe(1);
    expect(spaceMeta(a, 'text').cached).toBeUndefined();
    expect(spaceMeta(b, 'text')).toMatchObject({ cached: true, embedMs: 0 });
  });

  it('validates hybrid options', async () => {
    await expect(h.ix.search({ q: 'x', filters: u1, hybrid: { weights: { nope: 1 } } })).rejects.toThrow(
      /unknown hybrid weight/,
    );
    await expect(h.ix.search({ q: 'x', filters: u1, hybrid: { vectors: { visual: [1] } } })).rejects.toThrow(
      /expected 8/,
    );
    await expect(h.ix.search({ q: 'x', filters: { ...u1, nope: 1 } })).rejects.toThrow(/not filterable/);
  });

  it('namespace tenancy queries the tenant namespace', async () => {
    const n = make({ tenantMode: 'namespace' });
    await n.ix.upsert(clips);
    const r = await n.ix.search({ q: 'golden retriever frisbee', filters: { ownerId: 'u2' } });
    expect(ids(r)).toEqual(['c5']);
    expect(spaceMeta(r, 'text').namespace).toBe('u2');
  });
});

describe('configuration', () => {
  const store = new MemoryVectorStore({ dimensions: 8 });
  it('rejects invalid setups', () => {
    const kw = new MemoryIndex<Clip>('clips', schema, '1');
    expect(() => new HybridIndex({ keyword: kw, spaces: [] })).toThrow(/at least one/);
    expect(() => new HybridIndex({ keyword: kw, spaces: [{ name: 'v', store }] })).toThrow(/embedder or a vectorField/);
    expect(
      () => new HybridIndex({ keyword: kw, spaces: [{ name: 'keyword', store, vectorField: 'x', dimensions: 8 }] }),
    ).toThrow(/space name/);
    expect(
      () =>
        new HybridIndex({
          keyword: kw,
          spaces: [{ name: 'v', store, vectorField: 'x', dimensions: 8 }],
          tenant: { field: 'caption' },
        }),
    ).toThrow(/filterable/);
    expect(
      () =>
        new HybridIndex({
          keyword: kw,
          spaces: [{ name: 'v', store, vectorField: 'x', dimensions: 8 }],
          metadata: { caption: 'string' },
        }),
    ).toThrow(/neither filterable/);
  });

  it('lists the Vectorize setup', () => {
    const { ix } = make();
    expect(ix.requiredMetadataIndexes()).toEqual([
      { property: 'videoId', type: 'string' },
      { property: 'duration', type: 'number' },
      { property: 'shotType', type: 'string' },
      { property: 'ownerId', type: 'string' },
    ]);
    expect(ix.setupCommands({ text: 'clips-text' })).toContain(
      'npx wrangler vectorize create-metadata-index clips-text --property-name ownerId --type string',
    );
  });
});
