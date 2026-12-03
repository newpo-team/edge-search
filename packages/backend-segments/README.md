# @edge-search/segments

Full-text search over 100M+ documents from Cloudflare Workers: immutable index segments in R2, read with ranged
GETs and a bounded amount of memory per query (pages + a few decoded posting blocks — never a whole object). BM25
with global statistics, block-max pruning, filters, facets, sorting with zone maps, typos, prefixes, phrases,
synonyms, boosts, geo, highlights and stable cursors; writes as new segments + tombstones with an atomic manifest
switch; tiered merges and garbage collection.

```ts
import { r2Store, SegmentsIndex, SharedPageCache } from '@edge-search/segments';

const pages = new SharedPageCache(16 << 20); // isolate-wide page LRU
export default {
  async fetch(req: Request, env: { INDEX: R2Bucket }, ctx: ExecutionContext) {
    const jobs = new SegmentsIndex({
      store: r2Store(env.INDEX),
      name: 'jobs',
      schema,
      pages: { shared: pages, cache: caches.default, waitUntil: (p) => ctx.waitUntil(p) },
    });
    return Response.json(await jobs.search({ q: new URL(req.url).searchParams.get('q') ?? '' }));
  },
};
```

Bulk loads are built offline and attached:

```sh
es-segments build --schema schema.json --name jobs --input jobs.ndjson.gz --target ./index      # local directory
es-segments build --schema schema.json --name jobs --input jobs.ndjson.gz \
  --target https://search.example.com/v1/indexes/jobs/store                                      # through a Worker
es-segments compact | merge --all | gc | info  …
```

The search Worker (`@edge-search/worker`) serves it with `backend: 'segments'`. Docs: [design](../../docs/segments-design.md),
[benchmarks](../../docs/benchmarks.md#segments-backend-r2), [scaling guide](../../docs/scaling.md),
[limitations](../../docs/limitations.md#segments).
