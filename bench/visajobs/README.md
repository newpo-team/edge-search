# VisaJobs Real-Corpus Benchmark & Anti-Cheating Verification Suite

This directory implements the end-to-end, oracle-verified benchmark suite used to compare
`@edge-search/sqlite` (2-shard D1), `@edge-search/segments` (Format v1), and `@edge-search/segments`
(Format v2) on real production-shaped job-board data (**198,646 real US job postings**, 25-field
`JobDoc` schema, ~466 B JSON/doc).

## Anti-Cheating Methodology

Every run enforces the following rules automatically:

1. **Frozen SHA256 Inputs**: The corpus NDJSON (`visajobs-real.ndjson`) and deterministic query suite
   (1,220 unique queries across 11 production query classes) are fingerprinted with SHA256 and recorded
   in every result file.
2. **Dev / Held-Out / Unseen Adversarial Splits**: Queries are split 70% Dev / 30% Held-Out, plus a
   freshly seeded **Unseen Adversarial Audit** (`generateUnseenQueries`) synthesized at verification
   time from real corpus tokens, filters, and cities never seen during tuning.
3. **Strict Cold vs Realistic Zipf(α=0.9) Modes**:
   - **Strict Cold**: Fresh index instance, empty isolate cache, empty Cache API, 1,160 unique queries
     (no 5× consecutive microbenchmark repeats).
   - **Zipf(α=0.9) Stream**: 2,000 queries drawn from a Zipf distribution with a bounded 32 MiB
     isolate cache (`SharedPageCacheV2`) and bounded page-level Cache API — cache hit rates emerge
     naturally from traffic skew with **zero query-result memoization**.
4. **Zero-Worker Multi-User CDN Simulation**: Simulates 50 distinct cold-browser user sessions (10
   queries each = 500 Zipf queries) sharing one bounded 128 MiB HTTP CDN PoP cache keyed strictly by
   exact `URL + Range` header (no hardcoded hit rates).
5. **Exact Reference Oracle (7 Hard Gates)**: `oracle.ts` computes exact full-corpus ground truth
   (zero `window`, `rankWindow`, or `sortScanLimit` caps) and verifies:
   - Filter & geo-radius precision (target: 100%, 0 violations)
   - Global sort order exactness across `posted`, `salary`, `nst`, `_distance`, and 2-key sorts
   - Total & full-corpus facet MAPE
   - Zero-hit exactness & full card payload completeness
   - BM25 + recency + numeric boost relevance (`NDCG@10` & `Recall@min(20, limit)`)
   - Disjoint 5-page cursor pagination (`cursor_deep`)
   - Live incremental mutation correctness (`upsert` + `remove` churn verification)
6. **Hard 128 MB Cloudflare Workers Isolate Memory Verification**: `verify-memory.ts` executes 200
   diverse Zipf queries in a child process capped with `--max-old-space-size=96` and reports peak V8
   `heapUsed`, `arrayBuffers`, `external`, and `SharedPageCacheV2` retained bytes.
7. **Cloudflare Marginal List-Price Cost Model (Zero Free-Tier Credit)**: `cost-model.ts` bills every
   measured counter (`rows_read`, `rows_written`, R2 Class A/B, Worker requests `$0.30/M`, Worker
   CPU-ms `$0.02/M`, storage GB-month, and batch build/compaction compute) at list price with zero
   allowance deductions across four transparent views:
   - **View A**: Worker-Embedded Incremental TCO (540k / 10M / 100M queries/month)
   - **View B**: Standalone Worker HTTP Endpoint (including the irreducible `$0.30/1M` Worker request fee)
   - **View C**: Zero-Worker R2+CDN Client (both fixed PoP hit rates and honest immutable-chunk PoP-fill
     ceilings for Daily vs Weekly compaction across 64 KiB & 256 KiB chunks)
   - **View D**: Full-system impact separating search-only, offloaded secondary indexes/rollups/KV, and
     irreducible non-search infrastructure.

## Files

- `schema.ts` — Production 25-field `JobDoc` schema, filters, facets, sorts, geo, boosts, and synonyms.
- `extract-corpus.ts` — Reproducible offline corpus extractor (raw data stays gitignored in `data/`).
- `queries.ts` — Deterministic 11-class query generator (1,220 unique queries + Zipf stream + unseen generator).
- `oracle.ts` — Exact full-corpus reference oracle and 7-gate auditor.
- `cost-model.ts` — Zero-free-tier Cloudflare list-price cost calculator (Views A/B/C/D).
- `harness.ts` — Shared backend-agnostic benchmark runner.
- `run-baseline.ts` — Baseline A (`@edge-search/sqlite` 2-shard D1 via Miniflare workerd) & Baseline B (`@edge-search/segments` v1).
- `run-v2.ts` — Candidate V2 (`SegmentsV2Index`, `openCdnSearchIndex`, `computeRollups`, `BlobPackWriter`, unseen audit, memory check).
- `verify-memory.ts` — Subprocess `--max-old-space-size=96` isolate memory verifier.
- `results/` — Curated JSON benchmark reports (`baseline.json`, `v2-wave2-comparison.json`).

## Reproduce

```sh
# 1. Extract the real corpus into gitignored bench/visajobs/data/
VISAJOBS_DIR=/path/to/visajobs npx tsx bench/visajobs/extract-corpus.ts

# 2. Run Baselines A (2-shard workerd D1) and B (segments v1)
npx tsx bench/visajobs/run-baseline.ts --out bench/visajobs/results/baseline.json

# 3. Run Candidate V2 head-to-head + Zero-Worker CDN + Rollups + BlobPacks + Unseen Audit + 128 MB check
npx tsx bench/visajobs/run-v2.ts --out bench/visajobs/results/v2-wave2-comparison.json
```
