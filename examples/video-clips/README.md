# Video clip library (hybrid search)

Users search their own footage by what is said (transcript), what is shown (caption) and tags, in their own words:
"the moment the dog catches the toy" finds "Golden retriever catches a frisbee". Keyword search on D1 (FTS5), vector
search on Vectorize with Workers AI embeddings, fused per query; every search is scoped to one user.

- `src/clips.ts` — the clip schema (id, ownerId, videoId, start/end/duration, transcript, caption, tags, shotType,
  thumbnail), a streaming synthetic clip generator, the judged relevance set and sample searches.
- `src/index.ts` — the Worker: `POST /clips` (NDJSON, streamed), `POST /frames` (frame vectors you computed, optional
  `FRAMES` index), `GET /search?q=…&video=…&shot=…&maxDuration=…&tags=…&mode=…` with `x-user-id`.

Setup:

```sh
npx wrangler d1 create clips                  # put the id in wrangler.jsonc
npx wrangler vectorize create clips-text --dimensions 768 --metric cosine
for p in ownerId:string videoId:string shotType:string duration:number; do
  npx wrangler vectorize create-metadata-index clips-text --property-name ${p%%:*} --type ${p##*:}
done
npx wrangler secret put ADMIN_KEY
pnpm --filter @edge-search/example-video-clips deploy
```

Searches the library runs (owner filter added from the session):

| Search                     | Request                                                           |
| -------------------------- | ----------------------------------------------------------------- |
| find a moment, own words   | `q: 'people celebrating at night with explosions in the sky'`     |
| words from the transcript  | `q: 'we started the company in a garage', prefix: false`          |
| typeahead                  | `q: 'firew'` (prefix completion on the keyword side)              |
| within one video           | `filters: { videoId: 'ast_…' }` (pushed into the vector query)    |
| short clips / wide shots   | `filters: { duration: { lte: 8 }, shotType: 'wide' }` (pushed)    |
| by tag                     | `filters: { tags: 'kitchen' }` (checked on the vector candidates) |
| by look (frame embeddings) | `hybrid: { vectors: { frames: embed(q) } }`                       |

Relevance on the judged set: [docs/hybrid.md](../../docs/hybrid.md#relevance).
