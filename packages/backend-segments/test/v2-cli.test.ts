import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Doc, SearchSchema } from '@edge-search/core';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { buildSegmentsV2, cli, fsStoreV2 } from '../node/index.js';
import { SegmentsV2Index } from '../src/v2/index.js';

interface CatalogDoc extends Doc {
  id: string;
  title: string;
  category: string;
  postedAt: number;
  rating: number;
  price: number;
}

const CATALOG_SCHEMA: SearchSchema<CatalogDoc> = {
  id: 'id',
  fields: { title: { weight: 2 } },
  filterable: ['category'],
  facets: ['category'],
  sortable: ['postedAt', 'rating', 'price'],
};

const dirs: string[] = [];
async function makeTmp(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'es-v2-cli-'));
  dirs.push(d);
  return d;
}

afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

function makeCatalog(count: number, startId = 0, label = 'initial'): CatalogDoc[] {
  const cats = ['electronics', 'books', 'home', 'garden'];
  const out: CatalogDoc[] = [];
  for (let i = 0; i < count; i++) {
    const id = startId + i;
    out.push({
      id: `doc-${id}`,
      title: `${label} wireless sensor ${id} ${i % 2 === 0 ? 'pro' : 'lite'}`,
      category: cats[id % cats.length]!,
      postedAt: 1_700_000_000 + id * 60,
      rating: (id * 19) % 100,
      price: 500 + ((id * 37) % 4500),
    });
  }
  return out;
}

describe('es-segments CLI --format v2', () => {
  it('prints v2 flags in --help output', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await cli(['--help']);
      const out = spy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(out).toContain('--format v1|v2');
      expect(out).toContain('--primary-sort');
      expect(out).toContain('--secondary-order');
    } finally {
      spy.mockRestore();
    }
  });

  it('builds, inspects (info), searches, compacts, and gcs a Format v2 directory index', async () => {
    const dir = await makeTmp();
    const target = join(dir, 'index');
    const schemaPath = join(dir, 'schema.json');
    const batch1Path = join(dir, 'batch1.ndjson');
    const batch2Path = join(dir, 'batch2.ndjson');

    await writeFile(schemaPath, JSON.stringify(CATALOG_SCHEMA));
    await writeFile(
      batch1Path,
      makeCatalog(250, 0, 'v1')
        .map((d) => JSON.stringify(d))
        .join('\n'),
    );
    // Batch 2 overwrites doc-220..doc-249 (30 tombstones in seg 3) and adds doc-250..doc-319 -> 320 unique live docs!
    await writeFile(
      batch2Path,
      makeCatalog(100, 220, 'v2')
        .map((d) => JSON.stringify(d))
        .join('\n'),
    );

    const base = ['--format', 'v2', '--schema', schemaPath, '--name', 'catalog', '--target', target];

    // 1. Multi-segment build with primary + composite secondary sort orders
    await cli([
      'build',
      ...base,
      '--input',
      batch1Path,
      '--segment-docs',
      '100',
      '--primary-sort',
      'postedAt:desc',
      '--secondary-order',
      'rating:desc,postedAt:desc',
      '--secondary-order',
      'price:asc',
    ]);

    // 2. Append delta batch overlapping IDs 200..249 + adding 250..299
    await cli([
      'build',
      ...base,
      '--input',
      batch2Path,
      '--segment-docs',
      '100',
      '--primary-sort',
      'postedAt:desc',
      '--secondary-order',
      'rating:desc,postedAt:desc',
      '--secondary-order',
      'price:asc',
    ]);

    // 3. `info --format v2` prints valid JSON manifest summary
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    let infoJson: {
      format: number;
      generation: number;
      docs: number;
      segments: Array<{ id: string; docs: number; deleted: number; secondaryOrders: string[]; bytes: number }>;
    };
    try {
      await cli(['info', ...base]);
      infoJson = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as typeof infoJson;
    } finally {
      logSpy.mockRestore();
    }

    expect(infoJson.format).toBe(2);
    expect(infoJson.docs).toBe(320);
    expect(infoJson.segments.length).toBe(4);
    expect(infoJson.segments[0]!.secondaryOrders).toEqual(['rating:desc,postedAt:desc', 'price:asc']);
    expect(infoJson.segments.every((s) => s.bytes > 0)).toBe(true);

    // 4. SegmentsV2Index queries the CLI-built directory cleanly
    const ix = new SegmentsV2Index<CatalogDoc>({
      store: fsStoreV2(target),
      name: 'catalog',
      schema: CATALOG_SCHEMA,
      manifestTtlMs: 0,
    });
    expect(await ix.count()).toBe(320);

    const beforeCompact = await ix.search({
      q: 'wireless pro',
      filters: { category: 'electronics' },
      sort: [
        { field: 'rating', dir: 'desc' },
        { field: 'postedAt', dir: 'desc' },
      ],
      facets: ['category'],
      limit: 10,
    });
    expect(beforeCompact.hits.length).toBe(10);
    expect(beforeCompact.meta?.sortExact).not.toBe(false);
    for (let i = 1; i < beforeCompact.hits.length; i++) {
      const prev = beforeCompact.hits[i - 1]!.doc!;
      const cur = beforeCompact.hits[i]!.doc!;
      expect(prev.rating >= cur.rating).toBe(true);
      if (prev.rating === cur.rating) expect(prev.postedAt >= cur.postedAt).toBe(true);
    }
    // Verify updated doc-220 reflects batch 2 title ("v2 ...")
    const [updatedDoc] = await ix.get(['doc-220']);
    expect(updatedDoc?.title).toContain('v2 wireless sensor 220');

    // 5. `compact --format v2 --all` merges all 4 segments into 1 clean base segment with 0 tombstones
    await cli(['compact', ...base, '--all', '--inline-docs', 'false']);

    const logSpy2 = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    let postCompactInfo: typeof infoJson;
    try {
      await cli(['info', ...base]);
      postCompactInfo = JSON.parse(String(logSpy2.mock.calls[0]?.[0])) as typeof infoJson;
    } finally {
      logSpy2.mockRestore();
    }
    expect(postCompactInfo.docs).toBe(320);
    expect(postCompactInfo.segments.length).toBe(1);
    expect(postCompactInfo.segments[0]!.deleted).toBe(0);
    expect(postCompactInfo.segments[0]!.secondaryOrders).toEqual(['rating:desc,postedAt:desc', 'price:asc']);

    // 6. `gc --format v2 --grace-ms 0` removes all 4 unreferenced pre-compaction segment files
    await cli(['gc', ...base, '--grace-ms', '0']);
    const segDirFiles = await readdir(join(target, 'catalog', 'seg'));
    expect(segDirFiles.length).toBe(2); // 1 compacted .eseg + 1 standalone .docs

    // 7. Post-compaction search matches pre-compaction results identically!
    const afterCompact = await ix.search({
      q: 'wireless pro',
      filters: { category: 'electronics' },
      sort: [
        { field: 'rating', dir: 'desc' },
        { field: 'postedAt', dir: 'desc' },
      ],
      facets: ['category'],
      limit: 10,
    });
    expect(afterCompact.total).toBe(beforeCompact.total);
    expect(afterCompact.hits.map((h) => h.id)).toEqual(beforeCompact.hits.map((h) => h.id));
  });

  it('exposes buildSegmentsV2 programmatically from @edge-search/segments/node', async () => {
    const dir = await makeTmp();
    const store = fsStoreV2(join(dir, 'prog'));
    const manifest = await buildSegmentsV2(makeCatalog(75), {
      schema: CATALOG_SCHEMA,
      store,
      name: 'prog',
      segmentDocs: 40,
      inlineDocs: true,
    });
    expect(manifest.docs).toBe(75);
    expect(manifest.segments.length).toBe(2);

    const ix = new SegmentsV2Index<CatalogDoc>({ store, name: 'prog', schema: CATALOG_SCHEMA });
    const res = await ix.search({ q: 'sensor', limit: 5 });
    expect(res.total).toBe(75);
    expect(res.hits.length).toBe(5);
  });
});
