# Hybrid search (keyword + vector)

`@edge-search/hybrid` adds semantic search to any edge-search index. It wraps the keyword index with one or more
**vector spaces** (each a [Cloudflare Vectorize](https://developers.cloudflare.com/vectorize/) index), embeds text
with [Workers AI](https://developers.cloudflare.com/workers-ai/) or takes vectors you computed elsewhere, runs the keyword
query and the vector queries in parallel and fuses the ranked lists with weighted reciprocal rank fusion (RRF).

Use it when users describe what they want in their own words: "the moment the dog catches the toy" finds a clip
captioned "Golden retriever catches a frisbee", even though the two share no content word. Exact words (names,
quotes from a transcript, typeahead) still rank first through the keyword side.

- [Quick start](#quick-start)
- [How a search runs](#how-a-search-runs)
- [Tenancy](#tenancy-one-users-data-per-search)
- [Filters](#filters)
- [Writes and consistency](#writes-and-consistency)
- [Bring your own vectors](#bring-your-own-vectors)
- [Backfilling an existing index](#backfilling-an-existing-index)
- [Choosing an embedding model](#choosing-an-embedding-model)
- [Relevance](#relevance)
- [Latency and cost](#latency-and-cost)
- [Search Worker](#in-the-search-worker)
- [Limits and caveats](#limits-and-caveats)

## Quick start

```sh
npx wrangler vectorize create clips-text --dimensions 768 --metric cosine
# One metadata index per field you filter on inside the vector query — BEFORE writing any vector:
npx wrangler vectorize create-metadata-index clips-text --property-name ownerId --type string
npx wrangler vectorize create-metadata-index clips-text --property-name videoId --type string
npx wrangler vectorize create-metadata-index clips-text --property-name duration --type number
```

```jsonc
// wrangler.jsonc
"d1_databases": [{ "binding": "DB", "database_name": "clips", "database_id": "<id>" }],
"vectorize": [{ "binding": "CLIPS_TEXT", "index_name": "clips-text" }],
"ai": { "binding": "AI" }
```

```ts
import { HybridIndex, workersAiEmbedder } from '@edge-search/hybrid';
import { d1Driver, SqliteIndex } from '@edge-search/sqlite';

const clips = new HybridIndex<Clip>({
  keyword: new SqliteIndex<Clip>({ driver: d1Driver(env.DB), name: 'clips', schema }),
  spaces: [
    {
      name: 'text',
      store: env.CLIPS_TEXT,
      embedder: workersAiEmbedder(env.AI),
      embed: ['caption', 'transcript', 'tags'],
    },
  ],
  tenant: { field: 'ownerId' }, // every search must name exactly one owner
  metadata: { videoId: 'string', duration: 'number' }, // filtered inside the vector query
});

await clips.upsert(newClips); // embeds, writes D1, writes Vectorize
const res = await clips.search({
  q: 'the moment the dog catches the toy',
  filters: { ownerId: user.id, duration: { lte: 10 } },
  facets: ['tags'],
});
```

`clips.setupCommands({ text: 'clips-text' })` prints the wrangler commands for a configuration. The full example,
with a clip schema, synthetic data and the searches a clip library runs, is in
[examples/video-clips](../examples/video-clips).

## How a search runs

```
          ┌── keyword index (D1 / DO / memory): q + filters, `candidates` hits, facets, total ──┐
request ──┤                                                                                    ├─► weighted RRF ─► check vector-only
          └── per space: embed q (Workers AI, cached) → Vectorize query(topK, filter/namespace) ┘    hits against the keyword index ─► page
```

1. Validate filters (same errors as the keyword index) and the tenant.
2. In parallel: the keyword search (page 1, `candidates` hits, facets) and, per vector space, the query embedding
   (skipped when the same text was embedded recently in this isolate, or when the request supplies the vector) and a
   Vectorize query with `topK = candidates` (≤ 100), `returnMetadata: 'none'`.
3. Fuse: `score(d) = Σ weightᵢ / (k + rankᵢ(d))` over the lists that returned `d` (k = 60).
4. Hits only the vector side found are fetched from the keyword index in one `get()` — it holds the documents —
   and checked against the request's filters and tenant. A vector whose document is gone, moved to another tenant or
   fails a filter is dropped (`meta.hybrid.spaces.<name>.dropped`).
5. Page the fused list. Keyword hits keep their highlights; vector-only hits have none (no word matched).

**Partial-match fallbacks.** When no document contains every query word, keyword backends fall back to documents
matching some of them (`meta.fallback`). For natural-language queries those matches are weak evidence, so their
list weight is multiplied by `fusion.fallbackWeight` (default 0.25; `meta.hybrid.keywordFallback`). On the judged
set this lifted paraphrase NDCG@10 from 0.72 to 0.83 (bge-base) without changing exact queries; `0` lifts it to
0.94 but ignores keyword evidence entirely in that case (a name in the transcript, say), so it isn't the default.

**Which requests are fused.** A request runs as a plain keyword search (`meta.hybrid.mode: 'keyword'`, with a
`reason`) when it has `sort`, `near`, an empty `q` without supplied vectors, `hybrid: false` or
`hybrid: { mode: 'keyword' }`. `mode: 'vector'` uses the vector spaces only (facets are then counted over the fused
candidates, `facetsExact: false`).

### Request options (`hybrid`)

| Option           | Default       | Meaning                                                                         |
| ---------------- | ------------- | ------------------------------------------------------------------------------- |
| `mode`           | `'hybrid'`    | `'hybrid'`, `'keyword'` or `'vector'`                                           |
| `weights`        | configured    | `{ keyword, <space>: number }`; 0 turns a list off                              |
| `k`              | 60            | RRF constant                                                                    |
| `fallbackWeight` | 0.25          | keyword weight multiplier when the keyword side fell back to partial matches    |
| `candidates`     | 50            | hits per side (vector side ≤ 100: Vectorize's topK limit)                       |
| `vectors`        | —             | `{ <space>: number[] }` query vectors you computed                              |
| `minScore`       | space setting | `{ <space>: number }` drop weaker vector matches                                |
| `explain`        | false         | `hit.hybrid = { ranks: { keyword: 3, text: 1 }, vectorScores: { text: 0.81 } }` |

### Response

Same `SearchResponse` shape as every backend, with honest flags for what is approximate:

| Field             | In fused results                                                                                                                                                                                                                                          |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `score`           | the RRF score (comparable within one response only)                                                                                                                                                                                                       |
| `total`           | keyword total + vector-only hits found; `totalExact: false` when any vector-only hit counted                                                                                                                                                              |
| `facets`          | from the keyword side (vector mode: from the candidates); `facetsExact` as the keyword side                                                                                                                                                               |
| `pages`, `cursor` | over the fused list (≤ `candidates` × lists); cursors are offsets, not stable under writes                                                                                                                                                                |
| `partial`         | true when a vector space failed — the keyword results are still returned                                                                                                                                                                                  |
| `meta.hybrid`     | `mode`, `reason`, `k`, `weights`, `keywordFallback`, `candidates`, `fused`, `keyword: { hits, total, ms }`, `spaces: { <name>: { hits, ms, embedMs, cached, supplied, namespace, pushed, postFiltered, dropped, error } }`, `approximate`, `cursorStable` |

Other `meta` fields (rows read, statements) come from the keyword side; the `get()` of vector-only hits adds about
one row read per hit on D1.

## Tenancy (one user's data per search)

With `tenant: { field }`, **every search must filter that field to exactly one value** — otherwise it throws
`invalid_request`, in every mode, so a missing filter can never search everyone's data. The tenant field must be
filterable and stored. Two ways to scope the vector side:

| `tenant.mode`        | How                                                            | Limits                                                   |
| -------------------- | -------------------------------------------------------------- | -------------------------------------------------------- |
| `'filter'` (default) | metadata field + `{ field: { $eq: id } }` on every query       | one of the 10 metadata indexes; no limit on tenants      |
| `'namespace'`        | the tenant is the vector's namespace; queries pass `namespace` | ≤ 50,000 namespaces per index (Workers Paid), ≤ 64 bytes |

The default is `filter` because a per-user library can outgrow 50,000 users, and Vectorize applies the metadata
filter before taking the top K ([metadata filtering](https://developers.cloudflare.com/vectorize/reference/metadata-filtering/)),
so a selective tenant filter doesn't starve the results. Choose `namespace` when tenants are few and large (e.g.
one per workspace) or you are out of metadata indexes.

Either way, isolation doesn't rest on Vectorize alone: every vector-only hit is re-checked against the stored
document's tenant field before it is returned (tested with stale vectors that still carry another owner).

## Filters

Filters run on both sides. On the keyword side exactly as on the backend. On the vector side:

| Filter                                        | Vector query               |
| --------------------------------------------- | -------------------------- |
| `field: v` / `field: [v]` / `{ all: [v] }`    | `{ $eq: v }`               |
| `{ any: [a, b] }`                             | `{ $in: [a, b] }`          |
| `{ not: [a, b] }`                             | `{ $nin: [a, b] }`         |
| `{ gte, gt, lte, lt }`                        | `{ $gte, $gt, $lte, $lt }` |
| several values with `all`, `near`, unmirrored | checked on the candidates  |

A field is pushed into the vector query only if it is listed in `metadata` (with its type: values are converted, so
`duration: '5'` filters the number 5). Vectorize metadata indexes take scalars, so array fields (tags) are not
mirrored — writing several values into a mirrored field throws. Filters that are not pushed run on the candidates
after the query (`meta.hybrid.spaces.<name>.postFiltered`): fewer candidates survive, so a selective unmirrored
filter costs vector recall — mirror the fields your users filter on most. A filter whose compact JSON reaches 2 KB
(Vectorize's limit) keeps only the tenant inside the query.

`metadata` + tenant may name at most 10 fields (Vectorize: 10 metadata indexes per index). Create each metadata
index **before** writing vectors: vectors written earlier aren't in it until re-upserted.

## Writes and consistency

The keyword index is the source of truth; vectors are a derived index.

- `upsert(docs)`: (1) build each vector — supplied in `vectorField`, or embedded from the space's text in batches
  of 100 — validating dimensions, ids (≤ 64 bytes) and the tenant, with no side effects yet; (2) upsert the keyword
  index (supplied vectors are stripped, never stored in D1); (3) upsert vectors in batches of ≤ 1,000 (the Workers
  binding limit) and delete the vectors of documents whose text became empty. Last write wins within a call.
- `remove(ids)`: keyword index first, then `deleteByIds` per space.
- Every step is an idempotent upsert or delete, so **retrying a failed call converges**. If a vector write fails
  after the keyword write, searches stay correct (the keyword side answers; stale vectors are dropped at query
  time) and only recall for those documents is reduced until the retry.
- Vectorize applies writes asynchronously: the result's `vectors.<space>.mutationIds` become queryable once
  processed (seconds to minutes; `vectorStatus()` returns `describe()` with the last processed mutation). Until then
  new documents are found by the keyword side only.

`HybridWriteResult` = the keyword `WriteResult` + `vectors: { <space>: { upserted, deleted, embedded, mutationIds } }`.

## Bring your own vectors

A space without an embedder takes vectors you computed — e.g. multimodal frame embeddings of each clip from a GPU
job, or text embeddings from another provider:

```ts
spaces: [
  { name: 'text', store: env.CLIPS_TEXT, embedder: workersAiEmbedder(env.AI) },
  { name: 'frames', store: env.CLIPS_FRAMES, vectorField: 'frameVector', dimensions: 768 },
];
await clips.upsert([{ ...clip, frameVector }]); // with the document, or later:
await clips.setVectors('frames', [{ id: clip.id, values }]); // ids not in the keyword index are skipped (`missing`)
await clips.search({ q, filters, hybrid: { vectors: { frames: queryVector } } }); // query side: you embed q too
```

When an upsert carries no vector for such a space, the stored vector is kept (`onMissing: 'keep'`, default) — frame
vectors typically arrive after the clip was indexed. A space with an embedder can also take supplied vectors; they
win over embedding. A space with neither an embedder nor a supplied query vector is skipped at query time.

`@cf/google/embeddinggemma-2` on Workers AI embeds text, images, video and audio into one 768-dimension space, so
frames embedded with it can be searched with text queries embedded by the same model (images go in as base64 data
URIs via `messages`; the embedder in this package sends text only).

## Backfilling an existing index

`backfill(pages)` streams pages of stored documents through the embedder and writes vectors only — memory stays at
one page:

```ts
await clips.backfill(sqliteIndex.export(200)); // or any AsyncIterable<Doc[]>
```

A long backfill outlives one request; the search Worker's `POST /v1/indexes/:name/vectors/backfill` processes a
resumable chunk (`{ cursor, maxDocs }` → `{ docs, vectors, next }`), and with a queue bound it re-enqueues itself
until every shard is done. Re-running a chunk is harmless.

## Choosing an embedding model

`workersAiEmbedder(env.AI, { model })` knows these Workers AI models (dimensions, input format, the model's
recommended query/document prefixes). Prices from [Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/)
(checked 2026-12-03); NDCG@10 on the judged clip set, hybrid with defaults:

| Model                                 | Dims | Languages                | $ / M tokens | Paraphrase | Exact |
| ------------------------------------- | ---- | ------------------------ | ------------ | ---------- | ----- |
| `@cf/baai/bge-small-en-v1.5`          | 384  | English                  | 0.020        | 0.823      | 0.955 |
| `@cf/baai/bge-base-en-v1.5` (default) | 768  | English                  | 0.067        | 0.827      | 0.959 |
| `@cf/baai/bge-large-en-v1.5`          | 1024 | English                  | 0.204        | 0.843      | 0.956 |
| `@cf/baai/bge-m3`                     | 1024 | multilingual             | 0.012        | 0.812      | 0.957 |
| `@cf/qwen/qwen3-embedding-0.6b`       | 1024 | multilingual             | 0.012        | 0.851      | 0.959 |
| `@cf/google/embeddinggemma-2`         | 768  | multilingual, multimodal | 0.0017       | 0.865      | 0.949 |

The default stays `bge-base-en-v1.5` (widely used, stable). For new indexes, `embeddinggemma-2` scored best on
paraphrases, is the cheapest by far, is multilingual and shares its space with image/video embeddings — worth
choosing, with the caveat that it is the newest. Vectorize cost scales with dimensions (see below), so 384–768
dimensions are cheaper to store and query than 1024. Changing the model means re-embedding everything (new index).

Texts are cut to 2,000 characters (bge's 512-token window) before embedding; query embeddings are cached per isolate
(LRU, 512 entries).

## Relevance

`pnpm relevance:hybrid` (needs Workers AI credentials the first time; embeddings are cached in `bench/.local/`):
266 synthetic clips of one owner (40 moments × 6 clips, 20 filler clips), 123 judged queries — 82 **paraphrased**
(no content word shared with the captions: "feline taking a snooze" for "Tabby cat sleeping in a patch of
sunlight") and 41 **exact** (the caption's own words). Grades: 3 = the moment asked for, 2 = same moment captioned
differently (exact queries), 1 = a related moment. Exact (brute-force) vector search in memory, memory keyword
backend.

| NDCG@10 (bge-base-en-v1.5)  | Paraphrased | Exact | All   |
| --------------------------- | ----------- | ----- | ----- |
| keyword only                | 0.280       | 0.661 | 0.407 |
| vector only                 | 0.935       | 0.957 | 0.942 |
| hybrid (defaults)           | 0.827       | 0.959 | 0.871 |
| hybrid, `fallbackWeight: 1` | 0.719       | 0.959 | 0.799 |
| hybrid, `fallbackWeight: 0` | 0.935       | 0.959 | 0.943 |

Hybrid beats keyword-only on paraphrased queries by a wide margin and doesn't lose on exact ones (it gains: the
keyword side alone misses clips captioned in other words). On this synthetic set vector-only search is about as
good as hybrid — the captions are clean descriptions, which is the best case for embeddings; real libraries have
names, jargon and quoted phrases where the keyword side carries the result. Every model's numbers:
`bench/results/relevance-hybrid.json`.

## Latency and cost

**Latency: not yet measured on Vectorize.** By construction a hybrid search takes the slower of the keyword query and
(query embedding + Vectorize query), plus one keyword-index `get()` for the vector-only hits; a cached query
embedding skips the Workers AI call. `bench/hybrid/cloudflare.ts` (setup / load / measure / teardown of
`es-bench-hybrid-*` resources with the video-clips Worker: server p50/p95 of hybrid vs keyword-only, the embedding /
vector / keyword breakdown, and NDCG@10 on real Vectorize ANN) is written but has not been run yet.

**Cost: not yet measured on Vectorize** — the figures below are computed from list prices (checked 2026-12-03; Workers Paid includes 50M queried and 10M stored vector dimensions per month
and 10,000 Workers AI neurons per day):

| Item                                     | Price             | Per 1,000 hybrid queries (768 dims)                | Per 1M clips stored (768 dims)                                    |
| ---------------------------------------- | ----------------- | -------------------------------------------------- | ----------------------------------------------------------------- |
| Vectorize queried dimensions             | $0.01 / M         | 768k dims → **$0.0077**                            | stored vectors count once a month: 768M → **$7.68 / month**       |
| Vectorize stored dimensions              | $0.05 / 100M      | —                                                  | 768M → **$0.38 / month**                                          |
| Workers AI query embedding (bge-base)    | $0.067 / M tokens | ~20 tokens each, fewer with cache hits → ≤ $0.0013 | —                                                                 |
| Workers AI document embedding (bge-base) | $0.067 / M tokens | —                                                  | ~60 tokens per clip → **$4.0 once** ($0.10 with embeddinggemma-2) |
| D1 rows read for vector-only hits        | $0.001 / M        | ≤ 100k rows → $0.0001                              | —                                                                 |

So a hybrid query adds roughly **$0.009 per 1,000 queries** to the keyword cost, and 1M stored 768-dimension vectors
cost about **$8 per month** (the formula in [Vectorize pricing](https://developers.cloudflare.com/vectorize/platform/pricing/):
`(queried vectors + stored vectors) × dimensions × $0.01/M + stored vectors × dimensions × $0.05/100M`), before the
included amounts. Token counts per query and per clip are estimates. At 1024 dimensions multiply the Vectorize figures by 1.33; at 384 halve them. See also
[costs.md](costs.md#hybrid-search).

## In the search Worker

Add `hybrid` to an index config ([worker.md](worker.md#hybrid-indexes)):

```jsonc
"clips": {
  "backend": "d1", "d1": ["DB"], "schema": { … },
  "hybrid": {
    "spaces": [
      { "name": "text", "vectorize": "CLIPS_TEXT", "ai": "AI", "embed": ["caption", "transcript", "tags"] },
      { "name": "frames", "vectorize": "CLIPS_FRAMES", "vectorField": "frameVector", "dimensions": 768 }
    ],
    "tenant": { "field": "ownerId" },
    "metadata": { "videoId": "string", "duration": "number" }
  }
}
```

Search with `POST /v1/indexes/clips/search {"q", "filters", "hybrid": {…}}` or
`GET …/search?q=…&hybrid=vector&weights=keyword:1,text:2&explain=1`; RPC `search(index, { …, hybrid })`.

## Limits and caveats

- Vector side: approximate nearest neighbours; topK ≤ 100, so hybrid results page up to `candidates` per list
  (default 50) — deeper paging returns keyword-only results through `hybrid: false`.
- Cursors are offsets into the fused list: a write between pages can repeat or skip a hit (`cursorStable: false`).
- Sorted and geo (`near`) queries run as keyword searches.
- Vector ids are document ids: ≤ 64 bytes.
- Vectorize has no local simulation: use `MemoryVectorStore` (exact search with Vectorize's semantics — limits,
  operators, namespaces, metadata indexes, optional asynchronous writes) in tests and `wrangler dev`, or a remote
  binding.
- Range filters on Vectorize may lose accuracy above ~10M vectors (Vectorize docs); results stay correct because
  candidates are re-checked, but recall can drop.
