/**
 * A directory site with a few thousand listings: the memory backend, built from D1 and cached as a versioned gzip
 * snapshot in R2. Each isolate loads the snapshot once per data version (~1 ms searches afterwards).
 */
import { openMemoryIndex } from '@edge-search/memory';
import type { SearchSchema } from '@edge-search/core';

type Listing = {
  id: string;
  name: string;
  title: string;
  tags: string[];
  description: string;
  category: string;
  rank: number;
};

interface Env {
  DB: D1Database;
  SNAPSHOTS: R2Bucket;
}

const schema: SearchSchema<Listing> = {
  id: 'id',
  fields: { name: { weight: 5 }, title: { weight: 3 }, tags: { weight: 2 }, description: { weight: 1 } },
  filterable: ['tags', 'category'],
  facets: ['tags', 'category'],
  sortable: ['rank', 'name'],
};

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname !== '/search') return new Response('not found', { status: 404 });
    // The data version: bump it in the same transaction as every write to listings.
    const v = await env.DB.prepare("SELECT value FROM settings WHERE key = 'listings_version'").first<{
      value: string;
    }>();
    const index = await openMemoryIndex<Listing>(
      {
        version: v?.value ?? '0',
        store: env.SNAPSHOTS,
        load: async () =>
          (await env.DB.prepare('SELECT * FROM listings ORDER BY rank').all<Listing & { tags: string }>()).results.map(
            (r) => ({ ...r, tags: JSON.parse(r.tags) as string[] }),
          ),
        waitUntil: (p) => ctx.waitUntil(p),
      },
      'directory',
      schema,
    );
    const tag = url.searchParams.get('tag');
    const res = await index.search({
      q: url.searchParams.get('q') ?? '',
      filters: { tags: tag ? [tag] : undefined },
      facets: ['tags'],
      highlight: { fields: ['name', 'description'] },
      limit: 24,
      page: Number(url.searchParams.get('page') ?? 1),
    });
    return Response.json(res, { headers: { 'cache-control': 'public, max-age=30' } });
  },
};
