import { distanceKm, type SearchSchema } from '@edge-search/core';
import { runContract } from '@edge-search/core/testing';
import { describe, expect, it } from 'vitest';
import { openCdnSearchIndex } from '../src/v2/client.js';
import { SegmentsV2Index } from '../src/v2/index.js';
import { memoryStoreV2, SharedPageCacheV2, type FetchLike } from '../src/v2/store.js';

let seq = 0;

// 1. Full @edge-search/core SearchIndex contract test suite (all 19 contract tests!)
runContract(
  'segments-v2',
  async (schema, docs) => {
    const ix = new SegmentsV2Index({
      store: memoryStoreV2(),
      name: `v2c${seq++}`,
      schema,
      pages: { pageSize: 4096 },
    });
    await ix.upsert(docs);
    return ix;
  },
  { insertionOrder: false },
);

type Listing = {
  id: string;
  title: string;
  company: string;
  location: string;
  department: string;
  state: string;
  tier: string;
  role: string;
  remote: number;
  staffing: number;
  pay: string;
  posted: number;
  salary: number;
  nst: number;
  lat?: number;
  lng?: number;
};

const LISTING_SCHEMA: SearchSchema<Listing> = {
  id: 'id',
  fields: { title: { weight: 6 }, company: { weight: 3 }, location: { weight: 1.5 }, department: { weight: 1 } },
  filterable: ['state', 'tier', 'role', 'remote', 'staffing', 'pay'],
  facets: ['state', 'tier', 'role', 'remote', 'staffing', 'pay'],
  sortable: ['posted', 'salary', 'nst'],
  geo: { lat: 'lat', lng: 'lng' },
  ranking: {
    recency: { field: 'posted', unit: 's', scale: 21 * 86400, weight: 0.25 },
    numeric: [{ field: 'nst', factor: 0.08, modifier: 'log1p', max: 0.45 }],
    depth: 500,
  },
  text: { synonyms: { swe: ['software'], ml: ['machine'] } },
};

function makeListings(n: number): Listing[] {
  const states = ['CA', 'TX', 'NY', 'WA', 'MA', 'IL'];
  const tiers = ['strong', 'good', 'some', 'employer'];
  const roles = ['software-engineer', 'data-scientist', 'nurse', 'product-manager', 'analyst'];
  const titles = [
    'Senior Software Engineer',
    'Machine Learning Engineer',
    'Registered Nurse ICU',
    'Staff Backend Developer',
    'Product Manager Growth',
    'Data Scientist Analytics',
    'Kubernetes Platform Engineer',
  ];
  const companies = ['Acme Corp', 'Databricks', 'Cloudflare', 'OpenAI', 'Nvidia', 'Stripe', 'Palantir'];
  const cities: Array<[string, number, number]> = [
    ['San Francisco, CA', 37.7749, -122.4194],
    ['Austin, TX', 30.2672, -97.7431],
    ['New York, NY', 40.7128, -74.006],
    ['Seattle, WA', 47.6062, -122.3321],
    ['Boston, MA', 42.3601, -71.0589],
    ['Chicago, IL', 41.8781, -87.6298],
  ];
  const baseEpoch = 1_795_000_000;
  return Array.from({ length: n }, (_, i) => {
    const city = cities[i % cities.length]!;
    return {
      id: `job-${i}`,
      title: `${titles[i % titles.length]} ${i % 13}`,
      company: companies[i % companies.length]!,
      location: city[0],
      department: i % 2 === 0 ? 'Engineering' : 'Operations',
      state: states[i % states.length]!,
      tier: tiers[i % tiers.length]!,
      role: roles[i % roles.length]!,
      remote: i % 3,
      staffing: i % 7 === 0 ? 1 : 0,
      pay: i % 4 === 0 ? 'above2' : i % 4 === 1 ? 'above1' : i % 4 === 2 ? 'below' : '',
      posted: baseEpoch - ((i * 997) % 86400) * 60,
      salary: i % 5 === 0 ? 0 : 90_000 + ((i * 7919) % 180_000),
      nst: (i * 37) % 2500,
      ...(i % 6 === 0
        ? {}
        : { lat: city[1] + (((i * 17) % 100) - 50) * 0.005, lng: city[2] + (((i * 31) % 100) - 50) * 0.005 }),
    };
  });
}

describe('segments-v2 engine, exact sorts, boosts, lifecycle & Zero-Worker CDN client', () => {
  it('guarantees 100% exact primary, composite secondary, salary, and geo _distance sorts + deep cursors', async () => {
    const docs = makeListings(1200);
    const store = memoryStoreV2();
    const ix = new SegmentsV2Index<Listing>({
      store,
      name: 'listings',
      schema: LISTING_SCHEMA,
      primarySort: [{ field: 'posted', dir: 'desc' }],
      secondaryOrders: [
        [
          { field: 'nst', dir: 'desc' },
          { field: 'posted', dir: 'desc' },
        ],
        [{ field: 'salary', dir: 'desc' }],
      ],
      inlineDocsMaxDocs: 500, // forces standalone EDOC2 .docs file!
    });
    await ix.upsert(docs);

    // 1. Primary sort `posted desc` with filter + all 6 facets
    const caDocs = docs.filter((d) => d.state === 'CA');
    const rPosted = await ix.search({
      filters: { state: 'CA' },
      sort: [{ field: 'posted', dir: 'desc' }],
      facets: ['state', 'tier', 'role', 'remote', 'staffing', 'pay'],
      limit: 25,
    });
    expect(rPosted.total).toBe(caDocs.length);
    expect(rPosted.totalExact).toBe(true);
    expect(rPosted.facetsExact).toBe(true);
    expect(rPosted.meta?.sortExact).toBeUndefined(); // exact!
    expect(rPosted.facets.state).toEqual({ CA: caDocs.length });
    const expectedPosted = [...caDocs]
      .sort((a, b) => b.posted - a.posted)
      .slice(0, 25)
      .map((d) => d.posted);
    expect(rPosted.hits.map((h) => h.doc!.posted)).toEqual(expectedPosted);

    // 2. Precomputed composite secondary sort `[nst desc, posted desc]` + 5 cursor pages!
    const expectedComposite = [...caDocs]
      .sort((a, b) => b.nst - a.nst || b.posted - a.posted || a.id.localeCompare(b.id))
      .slice(0, 100)
      .map((d) => [d.nst, d.posted]);
    const gotComposite: Array<[number, number]> = [];
    const seenIds = new Set<string>();
    let cursor: string | undefined;
    for (let p = 0; p < 5; p++) {
      const res = await ix.search({
        filters: { state: 'CA' },
        sort: [
          { field: 'nst', dir: 'desc' },
          { field: 'posted', dir: 'desc' },
        ],
        limit: 20,
        cursor,
      });
      expect(res.hits).toHaveLength(20);
      for (const h of res.hits) {
        expect(seenIds.has(h.id)).toBe(false);
        seenIds.add(h.id);
        gotComposite.push([h.doc!.nst, h.doc!.posted]);
      }
      cursor = res.cursor ?? undefined;
    }
    expect(gotComposite).toEqual(expectedComposite);

    // 3. Secondary sort `salary desc`
    const rSal = await ix.search({
      filters: { remote: { any: ['1', '2'] } },
      sort: [{ field: 'salary', dir: 'desc' }],
      limit: 30,
    });
    const expSal = docs
      .filter((d) => d.remote === 1 || d.remote === 2)
      .sort((a, b) => b.salary - a.salary)
      .slice(0, 30)
      .map((d) => d.salary);
    expect(rSal.hits.map((h) => h.doc!.salary)).toEqual(expSal);

    // 4. Geo `near` + `_distance` exact sort
    const sf = { lat: 37.7749, lng: -122.4194, radiusKm: 80 };
    const rGeo = await ix.search({ near: sf, sort: [{ field: '_distance' }], limit: 25 });
    const expGeo = docs
      .filter((d) => d.lat !== undefined && d.lng !== undefined && distanceKm(sf, d.lat, d.lng) <= sf.radiusKm)
      .map((d) => ({ id: d.id, d: Math.round(distanceKm(sf, d.lat!, d.lng!) * 1000) / 1000 }))
      .sort((a, b) => a.d - b.d);
    expect(rGeo.total).toBe(expGeo.length);
    for (let i = 0; i < rGeo.hits.length; i++) {
      expect(Math.abs(rGeo.hits[i]!.distanceKm! - expGeo[i]!.d)).toBeLessThan(0.01);
    }
  });

  it('keeps boosted BM25 scores strictly positive even with heavy tombstones (no sign-inversion bug!)', async () => {
    const docs = makeListings(600);
    const ix = new SegmentsV2Index<Listing>({
      store: memoryStoreV2(),
      name: 'boosted',
      schema: LISTING_SCHEMA,
      primarySort: [{ field: 'posted', dir: 'desc' }],
    });
    await ix.upsert(docs);
    // Delete 40% of documents so tombstones exist and raw df > live docs could occur if unclamped!
    await ix.remove(docs.slice(0, 240).map((d) => d.id));
    expect(await ix.count()).toBe(360);

    const res = await ix.search({ q: 'software engineer', limit: 25 });
    expect(res.hits.length).toBeGreaterThan(10);
    // Every boosted score must be strictly positive and descending!
    for (let i = 0; i < res.hits.length; i++) {
      expect(res.hits[i]!.score).toBeGreaterThan(0);
      if (i > 0) expect(res.hits[i - 1]!.score).toBeGreaterThanOrEqual(res.hits[i]!.score);
    }
    // Verify synonyms + typos work seamlessly
    const synRes = await ix.search({ q: 'swe', limit: 10 });
    expect(synRes.total).toBeGreaterThan(0);
    const typoRes = await ix.search({ q: 'xoftware enginer', limit: 10 });
    expect(typoRes.total).toBeGreaterThan(0);
    expect(typoRes.suggestion).toBe('software engineer');
  });

  it('supports upsertChanged, multi-segment updates/deletes, compaction, gc, and clear', async () => {
    const docs = makeListings(120);
    const store = memoryStoreV2();
    const ix = new SegmentsV2Index<Listing>({
      store,
      name: 'lifecycle',
      schema: LISTING_SCHEMA,
      primarySort: [{ field: 'posted', dir: 'desc' }],
    });

    await ix.upsert(docs.slice(0, 80));
    // Re-upserting identical docs via upsertChanged writes 0!
    const noop = await ix.upsertChanged(docs.slice(0, 20));
    expect(noop).toEqual({ written: 0, skipped: 20, count: 0 });

    // Upsert 40 new + 5 modified -> creates delta segment (2 R2 PUTs!)
    store.resetStats();
    const modified = docs.slice(0, 5).map((d) => ({ ...d, title: 'Principal Quantum Architect' }));
    const deltaRes = await ix.upsertChanged([...modified, ...docs.slice(80, 120)]);
    expect(deltaRes.written).toBe(45);
    expect(store.stats.classA).toBe(2); // 1 inline delta .eseg PUT + 1 conditional CURRENT PUT!

    expect(await ix.count()).toBe(120);
    const qArch = await ix.search({ q: 'quantum architect' });
    expect(qArch.total).toBe(5);

    // Compact all segments into 1 clean segment + GC old files
    const comp = await ix.compact({ forceAll: true });
    expect(comp.compacted).toBe(true);
    expect(comp.manifest.segments).toHaveLength(1);
    expect(comp.manifest.docs).toBe(120);

    const gcRes = await ix.gc();
    expect(gcRes.deleted.length).toBeGreaterThanOrEqual(2);
    expect((await ix.search({ q: 'quantum architect' })).total).toBe(5);

    // Clear resets to empty
    await ix.clear();
    expect(await ix.count()).toBe(0);
    expect((await ix.search({ q: 'quantum' })).total).toBe(0);
  });

  it('serves Zero-Worker CDN client (openCdnSearchIndex) with HTTP Range + CDN hit tracking & strict memory bound', async () => {
    const docs = makeListings(400);
    const origin = memoryStoreV2();
    const writer = new SegmentsV2Index<Listing>({
      store: origin,
      name: 'jobs',
      schema: LISTING_SCHEMA,
      primarySort: [{ field: 'posted', dir: 'desc' }],
      secondaryOrders: [
        [
          { field: 'nst', dir: 'desc' },
          { field: 'posted', dir: 'desc' },
        ],
      ],
      inlineDocsMaxDocs: 100, // standalone .docs file
    });
    await writer.upsert(docs);

    // Simulate a Cloudflare R2 Custom Domain CDN serving Range GETs from `origin.objects`
    const edgeCache = new Map<string, Uint8Array>();
    const mockFetch: FetchLike = async (input, init) => {
      const url = new URL(String(input));
      const key = decodeURIComponent(url.pathname.replace(/^\/cdn\//, ''));
      const entry = origin.objects.get(key);
      if (!entry) return new Response(null, { status: 404 });
      const rangeHdr = new Headers(init?.headers).get('range');
      const cacheKey = `${key}|${rangeHdr ?? 'full'}`;
      const hit = edgeCache.has(cacheKey);
      let body: Uint8Array;
      let status = 200;
      if (rangeHdr) {
        const m = /^bytes=(\d+)-(\d+)$/.exec(rangeHdr);
        const start = Number(m![1]);
        const end = Math.min(entry.bytes.byteLength - 1, Number(m![2]));
        body = entry.bytes.slice(start, end + 1);
        status = 206;
      } else {
        body = entry.bytes.slice();
      }
      if (!hit) edgeCache.set(cacheKey, body);
      return new Response(body as BodyInit, {
        status,
        headers: {
          etag: entry.etag,
          'cf-cache-status': hit ? 'HIT' : 'MISS',
        },
      });
    };

    const budget = 256 << 10;
    const shared = new SharedPageCacheV2(budget);
    const client = openCdnSearchIndex<Listing>('https://r2.example.com/cdn', LISTING_SCHEMA, {
      name: 'jobs',
      fetch: mockFetch,
      pages: { pageSize: 8 << 10, budget, maxGet: 64 << 10, shared },
    });

    // Cold search through CDN client
    const q = { q: 'software engineer', filters: { state: 'CA' }, facets: ['tier', 'remote'], limit: 15 };
    const rClient = await client.search(q);
    const rDirect = await writer.search(q);
    expect(rClient.hits.map((h) => h.id)).toEqual(rDirect.hits.map((h) => h.id));
    expect(rClient.total).toBe(rDirect.total);
    expect(rClient.facets).toEqual(rDirect.facets);
    // Strict memory bound check!
    expect(shared.retainedBytes).toBeLessThanOrEqual(budget);
    expect(Number(rClient.meta?.peakBytes ?? 0)).toBeLessThanOrEqual(budget * 2);

    // Second query on a fresh client sharing the same CDN PoP edge cache hits CDN (0 origin Class B!)
    const client2 = openCdnSearchIndex<Listing>('https://r2.example.com/cdn', LISTING_SCHEMA, {
      name: 'jobs',
      fetch: mockFetch,
      pages: { pageSize: 8 << 10, budget, maxGet: 64 << 10 },
    });
    const r2 = await client2.search(q);
    expect(r2.hits.map((h) => h.id)).toEqual(rDirect.hits.map((h) => h.id));
    expect(client2.storeStats().cdnHits).toBeGreaterThan(0);
    expect(client2.storeStats().classB).toBe(0); // 100% CDN edge HIT -> $0 R2 Class B!

    // Read-only client rejects writes
    await expect(client.upsert(docs.slice(0, 1))).rejects.toThrow(/read-only/i);
  });
});
