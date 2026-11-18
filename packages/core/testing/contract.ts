/**
 * The behaviour every SearchIndex backend must have. A backend runs this suite with a factory:
 *
 *   runContract('sqlite', async (schema, docs) => { const ix = …; await ix.upsert(docs); return ix; });
 *
 * Scores differ between backends, so the assertions are about order and sets, not numbers.
 */
import { describe, expect, it } from 'vitest';
import type { SearchIndex, SearchRequest, SearchSchema } from '../src/types.js';

export type Product = {
  id: string;
  name: string;
  title: string;
  tags: string[];
  description: string;
  category: string;
  rank: number;
  price?: number;
};

export const schema: SearchSchema<Product> = {
  id: 'id',
  fields: { name: { weight: 5 }, title: { weight: 3 }, tags: { weight: 2 }, description: { weight: 1 } },
  filterable: ['tags', 'category'],
  facets: ['tags', 'category'],
  sortable: ['name', 'rank', 'price'],
  text: { synonyms: { film: ['video'] } },
};

export const products: Product[] = [
  { id: 'synthesia', name: 'Synthesia', title: 'AI video generation platform', tags: ['AI Avatars', 'Text to Video'], description: 'Create videos with AI avatars in 120 languages.', category: 'generator', rank: 3, price: 29 },
  { id: 'heygen', name: 'HeyGen', title: 'AI spokesperson videos', tags: ['AI Avatars'], description: 'Avatar videos and translation. Similar to Synthesia.', category: 'generator', rank: 1, price: 24 },
  { id: 'runway', name: 'Runway', title: 'Generative video', tags: ['Text to Video', 'Editing'], description: 'Gen-3 text to video model and an editor.', category: 'generator', rank: 2, price: 15 },
  { id: 'descript', name: 'Descript', title: 'Edit video by editing text', tags: ['Editing', 'Transcription'], description: 'Podcast and video editing, avatars not included.', category: 'editor', rank: 5, price: 12 },
  { id: 'avatar-studio', name: 'Avatar Studio', title: 'Photo avatars', tags: ['AI Avatars'], description: 'Photos into avatars.', category: 'generator', rank: 4 },
  { id: 'kling', name: 'Kling', title: '可灵 AI 视频生成', tags: ['Text to Video'], description: '快手推出的人工智能视频生成模型，支持文本生成视频。', category: 'generator', rank: 6, price: 10 },
]; // prettier-ignore

export type Factory = (s: SearchSchema<Product>, docs: Product[]) => Promise<SearchIndex<Product>>;

/** What a backend guarantees beyond the core contract. */
export interface Capabilities {
  /** Ties and empty queries come back in global insertion order (false for sharded indexes). Default true. */
  insertionOrder?: boolean;
  /** Ranks with corpus-wide statistics (false for sharded indexes, whose shards score locally). Default true. */
  globalStats?: boolean;
}

export function runContract(name: string, make: Factory, caps: Capabilities = {}): void {
  const order = caps.insertionOrder !== false;
  const stats = caps.globalStats !== false;
  describe(`SearchIndex contract: ${name}`, () => {
    const ids = async (b: SearchIndex<Product>, req: SearchRequest) => (await b.search(req)).hits.map((h) => h.id);

    it.skipIf(!stats)('ranks name > title > tags > description', async () => {
      const b = await make(schema, products);
      const r = await ids(b, { q: 'avatar' });
      expect(r[0]).toBe('avatar-studio');
      expect(r.at(-1)).toBe('descript');
      expect((await ids(b, { q: 'synthesia' }))[0]).toBe('synthesia');
    });

    it('tolerates typos, suggests corrections and completes the last word', async () => {
      const b = await make(schema, products);
      const typo = await b.search({ q: 'synthsia' });
      expect(typo.hits[0]?.id).toBe('synthesia');
      expect(typo.suggestion).toBe('synthesia');
      expect(await ids(b, { q: 'runwya' })).toContain('runway');
      expect((await ids(b, { q: 'desc' }))[0]).toBe('descript');
      expect(await ids(b, { q: 'desc', prefix: false })).toEqual([]);
      expect(await ids(b, { q: 'desc ' })).toEqual([]); // trailing space: the word is complete
      expect(await ids(b, { q: 'synthsia', fuzzy: false })).toEqual([]);
    });

    it('requires every word, falls back to partial matches only when nothing matches all', async () => {
      const b = await make(schema, products);
      expect(await ids(b, { q: 'avatar podcast' })).toEqual(['descript']);
      const partial = await ids(b, { q: 'podcast zebra' });
      expect(partial).toEqual(['descript']);
      // Cursor paging stays in partial-match mode.
      const all = await ids(b, { q: 'avatar zebra', limit: 100 });
      expect(all.length).toBeGreaterThan(2);
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 10; i++) {
        const r: Awaited<ReturnType<typeof b.search>> = await b.search({ q: 'avatar zebra', limit: 2, cursor });
        seen.push(...r.hits.map((h) => h.id));
        if (!r.cursor) break;
        cursor = r.cursor;
      }
      expect(seen.sort()).toEqual([...all].sort());
    });

    it('matches phrases in order and excludes words', async () => {
      const b = await make(schema, products);
      expect(await ids(b, { q: '"text to video"' })).toEqual(expect.arrayContaining(['runway', 'synthesia']));
      expect(await ids(b, { q: '"video text"' })).toEqual([]);
      const r = await ids(b, { q: 'avatar -photo' });
      expect(r).not.toContain('avatar-studio');
      expect(r).toContain('synthesia');
      expect(await ids(b, { q: '-video', filters: { category: ['generator'] } })).toEqual(['avatar-studio']);
    });

    it('applies synonyms and ignores stop-word-only queries', async () => {
      const b = await make(schema, products);
      expect(await ids(b, { q: 'film generation' })).toContain('synthesia');
      expect((await b.search({ q: 'the of' })).total).toBe(0);
    });

    it('segments CJK text', async () => {
      const b = await make(schema, products);
      expect(await ids(b, { q: '视频生成' })).toEqual(['kling']);
      expect(await ids(b, { q: '人工智能' })).toEqual(['kling']);
    });

    it('highlights matched words and reports matched terms', async () => {
      const b = await make(schema, products);
      const r = await b.search({ q: 'avatar', highlight: true, matches: true });
      const h = r.hits.find((x) => x.id === 'synthesia')!;
      expect(h.highlights?.description).toBe('Create videos with AI <mark>avatars</mark> in 120 languages.');
      expect(h.matches?.description).toEqual(['avatar']);
      const plain = (await b.search({ q: 'avatar' })).hits[0]!;
      expect(plain.highlights).toBeUndefined();
      expect(plain.matches).toBeUndefined();
      const pre = await b.search({ q: 'synth', highlight: { pre: '[', post: ']', fields: ['name'] } });
      expect(pre.hits[0]?.highlights).toEqual({ name: '[Synthesia]' });
    });

    it('filters (all / any / not / range) and counts facets over the whole match', async () => {
      const b = await make(schema, products);
      const r = await b.search({ filters: { tags: ['AI Avatars'] }, facets: ['tags', 'category'], limit: 1 });
      expect(r.hits).toHaveLength(1);
      // Counts must be exact whenever the response claims so (window-limited backends may extrapolate).
      if (r.totalExact) expect(r.total).toBe(3);
      if (r.facetsExact) {
        expect(Object.entries(r.facets.tags!)[0]).toEqual(['AI Avatars', 3]);
        expect(r.facets.category).toEqual({ generator: 3 });
      } else expect(Object.keys(r.facets.tags!)[0]).toBe('AI Avatars');
      expect(await ids(b, { q: 'video', filters: { tags: ['AI Avatars', 'Text to Video'] } })).toEqual(['synthesia']);
      expect(await ids(b, { filters: { category: 'editor' } })).toEqual(['descript']);
      expect((await ids(b, { filters: { tags: { any: ['Editing', 'Transcription'] } } })).sort()).toEqual([
        'descript',
        'runway',
      ]);
      expect(await ids(b, { filters: { category: { not: ['generator'] } } })).toEqual(['descript']);
      expect((await ids(b, { filters: { price: { gte: 12, lt: 25 } } })).sort()).toEqual([
        'descript',
        'heygen',
        'runway',
      ]);
      expect(await ids(b, { filters: { tags: { any: [] } } })).toHaveLength(products.length);
    });

    it('sorts (nulls last), pages and clamps', async () => {
      const b = await make(schema, products);
      expect(await ids(b, { sort: [{ field: 'rank' }] })).toEqual([
        'heygen',
        'runway',
        'synthesia',
        'avatar-studio',
        'descript',
        'kling',
      ]);
      expect(await ids(b, { sort: [{ field: 'name', dir: 'desc' }], limit: 2, page: 2 })).toEqual(['kling', 'heygen']);
      expect((await ids(b, { sort: [{ field: 'price', dir: 'desc' }] })).at(-1)).toBe('avatar-studio');
      expect((await ids(b, { sort: [{ field: 'price' }] })).at(-1)).toBe('avatar-studio');
      const sorted = await b.search({ sort: [{ field: 'rank' }], limit: 1 });
      expect(sorted.hits[0]?.sort).toEqual([1]);
      const last = await b.search({ limit: 2, page: 99 });
      expect(last).toMatchObject({ total: 6, pages: 3, page: 3, limit: 2 });
      expect(typeof last.took).toBe('number');
      expect(typeof last.version).toBe('string');
      await expect(b.search({ sort: [{ field: 'description' }] })).rejects.toThrow(/not sortable/);
    });

    it('pages with stable cursors', async () => {
      const b = await make(schema, products);
      for (const req of [{ q: 'video' }, { sort: [{ field: 'rank', dir: 'desc' as const }] }, {}]) {
        const all = await ids(b, { ...req, limit: 100 });
        const seen: string[] = [];
        let cursor: string | undefined;
        for (let i = 0; i < 10; i++) {
          const r: Awaited<ReturnType<typeof b.search>> = await b.search({ ...req, limit: 2, cursor });
          seen.push(...r.hits.map((h) => h.id));
          if (!r.cursor) break;
          cursor = r.cursor;
        }
        expect(seen).toEqual(all);
      }
      const first = await b.search({ q: 'video', limit: 1 });
      await expect(b.search({ q: 'avatar', cursor: first.cursor! })).rejects.toThrow(/cursor/);
      await expect(b.search({ cursor: 'garbage' })).rejects.toThrow(/cursor/);
    });

    it('a cursor survives an insert before it', async () => {
      const b = await make(schema, products);
      const p1 = await b.search({ sort: [{ field: 'rank' }], limit: 2 });
      await b.upsert([{ ...products[0]!, id: 'early', name: 'Early', rank: 0 }]);
      const p2 = await b.search({ sort: [{ field: 'rank' }], limit: 2, cursor: p1.cursor! });
      expect(p2.hits.map((h) => h.id)).toEqual(['synthesia', 'avatar-studio']);
    });

    it('returns stored docs, projects fields and gets by id', async () => {
      const b = await make(schema, products);
      const r = await b.search({ q: 'heygen', fields: ['title'] });
      expect(r.hits[0]?.doc).toEqual({ title: 'AI spokesperson videos' });
      expect((await b.search({ q: 'heygen', fields: [] })).hits[0]?.doc).toBeUndefined();
      expect((await b.search({ q: 'heygen' })).hits[0]?.doc?.rank).toBe(1);
      expect((await b.get(['runway', 'nope'])).map((d) => d.name)).toEqual(['Runway']);
    });

    it('upserts replace by id and deletes remove', async () => {
      const b = await make(schema, products);
      await b.upsert([{ ...products[2]!, name: 'Runway ML', tags: ['Editing'] }]);
      expect(await b.count()).toBe(6);
      const t2v = await ids(b, { filters: { tags: ['Text to Video'] } });
      expect(order ? t2v : t2v.sort()).toEqual(['synthesia', 'kling'].sort((a, z) => (order ? 0 : a < z ? -1 : 1)));
      expect(await ids(b, { q: 'runway ml' })).toEqual(['runway']);
      const del = await b.remove(['synthesia', 'nope']);
      expect(del.count).toBe(1);
      expect(await b.count()).toBe(5);
      expect(await ids(b, { q: 'synthesia' })).toEqual(['heygen']);
    });

    it('rejects filters, facets and sorts on undeclared fields', async () => {
      const b = await make(schema, products);
      await expect(b.search({ filters: { description: ['x'] } })).rejects.toThrow(/not filterable/);
      await expect(b.search({ facets: ['name'] })).rejects.toThrow(/not a facet/);
      await expect(b.search({ filters: { tags: { gte: 1 } } })).rejects.toThrow(/not sortable/);
    });
  });
}
