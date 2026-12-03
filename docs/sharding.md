# Sharding

A shard is one SQLite database: a D1 database or a Durable Object, each limited to 10 GB. `ShardedIndex` spreads
documents over N shards and searches them together.

## Routing

`shard = hash53(id) mod N` (`shardOf` in `@edge-search/core`). The hash is part of the public contract and never
changes between releases. Shard order is significant: never reorder, insert or remove entries of `shards`.

## Scatter-gather

Each search goes to every shard in parallel:

- page `p` asks every shard for its first `p × limit` hits and merges them (page × limit ≤ 1000);
- a **cursor** stores a resume point per shard (plus the previous page's last key), so each cursor page costs
  `limit` hits per shard at any depth and stays correct while documents are added;
- totals and facet counts are summed (each shard returns 1.5 × facetLimit + 10 values so merged top values are
  right; `facetsExact` is false if a shard's list was cut);
- "every word must match" is global: if any shard has full matches, other shards' partial-match fallbacks are
  dropped;
- **collapse**: every shard collapses its own matches; groups with the same value from several shards (a video's
  clips are spread by id hash) merge into the best hit with counts summed. Counts are exact only when every shard
  returned all its groups; paging re-reads earlier groups per shard;
- disjunctive facets are computed per shard and summed like other facets;
- a shard that throws or exceeds `timeoutMs` (default 5 s) is skipped: `partial: true`, `meta.shards[i].error`
  (`timedOut: true` for a timeout). A shard that fails fast (an overloaded or briefly unreachable database) is asked
  once more while at least half of its `timeoutMs` is left (`retried: true`). `allowPartial: false` throws instead,
  and a search where every shard failed throws `backend_error`. On a cursor page the skipped shard keeps its resume
  point, so the next page picks it up where it stopped (its hits may then sort before the previous page's last hit,
  but none is lost). Validation errors are thrown before any shard is called.

`meta.shards[i]` reports each shard's time (`took`, ms) and, for sqlite shards, its `rowsRead`, `statements`,
`roundTrips` and plan flags (`sortExact`, `rankWindowed`, `fallback`), so a slow or expensive shard is visible from
the response.

Latency is the slowest shard's; cost is the sum over shards (rows read scale with N for the per-shard window and
page).

## Are BM25 scores comparable across shards?

Each shard ranks with its own statistics (document count, document frequency, average length). With hash routing
every shard is a uniform random sample of the corpus, so a term's document frequency in a shard is ≈ global / N with
a relative standard deviation of about `1 / sqrt(df_shard)`; IDF depends on its logarithm. For any term in more than
~100 documents per shard the IDF error is well under 1%, so merging raw scores is close to what a single index would
do. The differential tests (4,000 documents over 4 shards) check that the sharded top 10 is as on-target as the
single index's and top scores are within 15%; on the relevance set the sharded configuration scores the same NDCG@10
as a single shard (see [relevance.md](relevance.md)).

Rare terms (df of a few per shard) are where shards disagree most — and where it matters least, since few documents
compete. If shards are not statistically alike (e.g. routed by tenant instead of id hash), use `merge: 'rrf'`
(reciprocal rank fusion), which needs no score calibration.

**Shared statistics (not built):** an exact alternative is to compute global document frequencies (sum of
`fts5vocab` counts over shards, refreshed by cron) and re-score each shard's top candidates in JS with global IDF.
FTS5's `bm25()` cannot take external statistics, so this would add a re-ranking pass over each shard's top k; it is
only worth it for very uneven shards.

## How many shards?

- **Capacity**: a shard holds ≈ 10 GB ÷ bytes per document. The benchmark job posting (≈ 920 B JSON, 4 text fields,
  prefix index `[3]`, 2 sort indexes) takes ≈ 1.8 KB/document → ≈ 5.5M per shard at the limit; plan for ≤ 60–70% of
  the limit (≈ 3.5M) to leave room for FTS merges and growth.
- **Latency**: FTS5 scores every match of a relevance query (≈ 2–2.5 µs per match per shard). N shards divide the
  matches per shard by N and run in parallel. A query matching 20% of a 5M corpus is ≈ 1M matches: ≈ 2 s on one
  shard, ≈ 0.5 s on four.
- **Cost**: rows read per query grow ≈ linearly with N (window + page per shard). See [costs.md](costs.md).

Pick N as a power of two (see rebalancing).

## Rebalancing (changing N)

Changing N moves documents: with `mod N` most documents change shard. Doubling is the cheap case: for N → 2N,
document `d` on shard `i` either stays on `i` or moves to `i + N` (because `h mod 2N ∈ {h mod N, h mod N + N}`), so
half of every shard moves and no shard receives documents from more than one source.

Procedure (no downtime):

1. Create shards `N … 2N-1`.
2. Dual-write: route new upserts/removes to both the old layout (N) and the new layout (2N).
3. Backfill: for each old shard `i`, `export()` its documents and upsert those with `hash mod 2N = i + N` into shard
   `i + N` (the worker's `/export` + `/ingest` endpoints do this through R2).
4. Switch reads to the 2N layout once the backfill finished (compare `count()` per shard).
5. Delete moved documents from the old shards (`remove` the ids with `hash mod 2N ≠ i`), stop dual writes.

Non-doubling changes (e.g. 3 → 5) work the same way but every shard both sends and receives. Consistent hashing
(jump hash) would reduce movement for arbitrary N; it is not used because the doubling path is simple and N is
usually small.
