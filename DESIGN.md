# edge-search — design (draft, 2026-11-18)

> **Status (2026-11-18):** implemented as the monorepo in this repository — `memory`, `sqlite` (D1 + Durable Object
> SQLite, FTS5 verified in DOs), `sharded` and the deployable `worker`; `segments` and the `vector` add-on are designed
> only (docs/segments-design.md, docs/roadmap.md). Current architecture: docs/architecture.md. This file is the original
> internal design draft (it names internal products) — remove or rewrite it before publishing the repository.


Internal full-text (+ optional semantic) search for our products, running on Cloudflare Workers with D1 and R2.
Replaces Meilisearch-style servers (the directory sites died when `search.nattergpt.com` went down).
Goals: no always-on server, near-zero cost at small scale, scales to millions (then hundreds of millions) of documents,
one API for every product.

## 1. Why build it

Checked 2026-11-18: nothing open source does this on Workers at scale.
- lyra.do (Workers + Durable Objects) — old demo, no scale evidence.
- Orama / MiniSearch — great in memory; Orama's own docs suggest server-side or chunking beyond ~10k docs.
- Quickwit, Blowfish (turbopuffer API on R2), Nixiesearch — index on object storage (right idea), but each needs its own
  always-on server.
- Cloudflare AI Search — managed hybrid, but $0.10 / 1k full-text and $0.75 / 1k hybrid queries ($100–750 per million).
- Pagefind — prefix-chunked static index fetched on demand: the model for our R2 layout, but build-time only.

## 2. Architecture

```
 product Worker ──► edge-search client (same isolate, or a service binding to the search Worker)
                        │
          ┌─────────────┼───────────────────────────────┐
          ▼             ▼                               ▼
   memory backend   D1 / DO-SQLite FTS5 backend     R2 segment backend (huge corpora)
   (snapshot in R2) (sharded; source of truth)      (immutable index segments in R2,
                                                     hot parts cached in Cache API + isolate)
```

- **Source of truth:** documents in D1 (or the product's own DB) — one row per doc, JSON fields, `updated_at`, `version`.
- **Index lives in R2:** every index (memory snapshot, segment files, shard manifests) is an immutable, versioned object
  in R2 (`<index>/<version>/…`). R2: ~$0.015/GB-month, no egress fees.
- **Query runs in the Worker:** load what the query needs from R2 (Cache API in front, isolate memory for hot parts),
  score, filter, facet, return.

### Backends (same API)

| Backend | Size | How | Notes |
|---|---|---|---|
| `memory` | ≤ ~50k docs | Orama/MiniSearch index built from D1, serialized snapshot in R2; each isolate loads it once (version check per request via KV/D1 row) | ~1 ms queries, $0 per query |
| `sqlite` | ≤ a few million docs per shard | D1 FTS5 (BM25, prefix queries, `trigram` table as typo fallback, `fts5vocab` for "did you mean") | pay per rows read; D1 FTS5 confirmed; verify FTS5 in Durable Object SQLite before using DOs |
| `sharded` | 10M–100M+ | N shards (D1 DBs or DO-SQLite, ≤10 GB each) by doc-id hash; scatter-gather in parallel, merge by score | global IDF stats optional (per-shard BM25 is close enough) |
| `segments` | 100M+ / cold archives | Pagefind/Lucene-style immutable segments in R2: term dictionary split by prefix → posting-list chunks → stored fields; WAL in a DO, background compaction to new segments | cheapest at huge scale; build only when needed |
| `vector` (add-on) | any | Workers AI embeddings + Vectorize; hybrid via reciprocal rank fusion with any keyword backend | "tools like X", intent queries |

## 3. API (backend-agnostic)

```ts
const idx = await openIndex(env, 'directory:video', schema)   // schema: fields + weights, filterable, facets, sortable
await idx.upsert(docs); await idx.remove(ids)                 // writes go to D1, index rebuild/segment append async
const r = await idx.search({ q, filters, facets, sort, page, limit, fuzzy, prefix })
// → { hits: [{ id, score, doc, highlights }], facets: { field: { value: count } }, total, took, version }
await idx.snapshot()                                          // memory backend: write snapshot to R2
```

## 4. Features to match Meilisearch
- Relevance: BM25 + field weights (name > title > tags > description), tie-break by popularity/recency.
- Search-as-you-type: prefix matching on the last term.
- Typos: fuzzy (edit distance 1–2 by term length) in memory; trigram fallback + vocab suggestions in SQLite.
- Filters + facet counts: exact on memory/sqlite; for very broad queries on huge corpora, precomputed facet counts.
- Highlights/snippets, stop words, synonyms (per-index list), multilingual tokenizers (CJK via Intl.Segmenter).

## 5. Write path / freshness
- Small indexes: on write, bump `version` in D1; a Queue/cron rebuilds the snapshot in R2; isolates reload on the next
  request that sees a newer version (seconds).
- SQLite: FTS5 triggers keep the index in step with the table (immediately consistent).
- Segments: WAL in a Durable Object (searchable immediately) + periodic compaction into R2 segments.

## 6. Cost sketch (prices from memory — verify against Cloudflare's pricing pages before relying on them)
- memory: R2 storage for snapshots (cents), $0 per query beyond the Worker request.
- 5M docs on sqlite: 2–4 shards, storage ≈ $1–5/month, ≈ a few thousand rows read per query ≈ $0.00001/query
  (≈ $10 per million queries).
- vs Cloudflare AI Search $100–750 per million queries; vs a Meilisearch server $50–300/month.

## 7. Open questions / to verify
1. FTS5 availability in Durable Object SQLite (D1 confirmed).
2. D1 per-database size limit today (docs vs third-party reports differ; plan for ≤10 GB per shard).
3. Isolate memory headroom (128 MB) for memory snapshots — cap memory backend by snapshot size, not doc count.
4. Cold-start cost of loading a snapshot from R2 (measure; keep snapshots ≤ ~5–10 MB compressed).

## 8. Plan
1. Now: interface + `memory` backend, used by the directory sites (~/dev/directory, branch `cf-rewrite`).
2. Next: `sqlite` backend on D1 + benchmark with a few million synthetic docs (latency p50/p95, rows read, cost).
3. Then: `sharded` + `vector` add-on; `segments` only when a product needs 100M+.
4. Adopt in Lovely Router (/models, /tools, docs search), Cashflowing (site lookup), others.
