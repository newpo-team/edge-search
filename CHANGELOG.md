# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).
All packages share one version.

## [Unreleased]

## [0.1.0] - 2026-11-18

First release.

### Added

- `@edge-search/core`: backend-agnostic `SearchIndex` API, schema validation, Unicode analyzer with `Intl.Segmenter`
  segmentation for CJK / Thai, stop words, plural stemming and synonyms; query syntax (phrases, exclusions, prefix
  completion); keyword and range filters; facets; highlighting and snippets; stable cursors; result merging (k-way,
  reciprocal rank fusion); gzip and NDJSON helpers; a backend contract test suite (`@edge-search/core/testing`).
- `@edge-search/memory`: in-memory BM25 index with typo tolerance, prefix search, phrases, synonyms, filters, facets,
  sorting, cursors and versioned gzip snapshots in R2 (`openMemoryIndex`).
- `@edge-search/sqlite`: FTS5 backend for Cloudflare D1, Durable Object SQLite and `node:sqlite` — query-time BM25
  column weights, keyword filters in the FTS index, bounded match window for counts and facets, exact sorting up to a
  scan limit, typo correction via `fts5vocab` and a vocabulary table, "did you mean" suggestions, partial-match
  fallback, chunked JSON-bound writes within D1 limits, schema migrations, reindex, export, `rankWindow`.
- `@edge-search/sharded`: scatter-gather over N shards with hash routing, per-shard timeouts and partial results,
  score or RRF merging, per-shard cursors.
- `@edge-search/worker`: deployable Worker with HTTP API, API keys, CORS, edge caching, service-binding RPC
  (`SearchRpc`), Durable Object shards (`SearchShard`), R2 → Queue bulk ingestion, R2 exports and a maintenance cron.
- Benchmarks (local workerd D1 at 100k / 1M / 5M documents, 1 / 2 / 4 shards; remote D1 calibration at 100k),
  relevance evaluation (NDCG@10, P@5, MRR), examples, documentation, CI.

### Changed (from the in-repo prototype)

- `highlights: true` (matched terms) is now `matches: true`; `highlight` returns marked-up text.
- `filters` accept `{ any }`, `{ all }`, `{ not }` and ranges besides arrays (arrays still mean "all of").
- Memory snapshots use format v2 (older snapshots are rebuilt from the source automatically).

[Unreleased]: https://github.com/OWNER/edge-search/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/OWNER/edge-search/releases/tag/v0.1.0
