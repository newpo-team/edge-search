# @edge-search/memory

In-memory search index for Cloudflare Workers (or any JS runtime): BM25 with field weights, typo tolerance, prefix
search, phrases, synonyms, filters, facets, sorting, cursors and highlights — with versioned gzip snapshots in R2 so
each isolate loads a prebuilt index once.

```ts
import { openMemoryIndex } from '@edge-search/memory';

const index = await openMemoryIndex(
  { version, store: env.BUCKET, load: () => loadAllDocs(), waitUntil: (p) => ctx.waitUntil(p) },
  'catalog',
  schema,
);
const res = await index.search({ q: 'ai avtar', facets: ['tags'] });
```

Best for up to ~50k short documents (snapshot ≤ 5–10 MB gzipped). Larger: [`@edge-search/sqlite`](../backend-sqlite).
Docs: [API](../../docs/api.md#edge-searchmemory), [architecture](../../docs/architecture.md#memory-backend).
