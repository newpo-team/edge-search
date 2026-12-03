# @edge-search/hybrid

Hybrid (keyword + vector) search for edge-search on Cloudflare: wraps any edge-search index (memory, D1 / Durable
Object SQLite, sharded) with [Vectorize](https://developers.cloudflare.com/vectorize/) vector spaces, embeds with
Workers AI or takes vectors you computed, queries both sides in parallel and fuses them with weighted reciprocal rank
fusion. Per-tenant scoping, filters on both sides, idempotent writes, streamed backfill.

```ts
import { HybridIndex, workersAiEmbedder } from '@edge-search/hybrid';
import { d1Driver, SqliteIndex } from '@edge-search/sqlite';

const clips = new HybridIndex<Clip>({
  keyword: new SqliteIndex<Clip>({ driver: d1Driver(env.DB), name: 'clips', schema }),
  spaces: [
    { name: 'text', store: env.CLIPS_TEXT, embedder: workersAiEmbedder(env.AI), embed: ['caption', 'transcript'] },
  ],
  tenant: { field: 'ownerId' },
  metadata: { videoId: 'string', duration: 'number' },
});
await clips.search({ q: 'the moment the dog catches the toy', filters: { ownerId: user.id } });
```

Docs: [hybrid search](../../docs/hybrid.md) · [API](../../docs/api.md#edge-searchhybrid) ·
example: [video-clips](../../examples/video-clips).
