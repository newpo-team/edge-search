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

## Moving a shard online

Moving a shard to another database (a database near its 10 GB limit, a shard sharing a database with busy
application tables, another region) works without downtime with four pieces:

| Piece                                               | Package       | What                                                                                                                                           |
| --------------------------------------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `DualWriteIndex({ old, new, mode, readFrom })`      | core          | A `SearchIndex` over two copies. `off`: old only. `dual`: writes to both (read side first), reads from `readFrom`. `new`: new only.            |
| `SqliteIndex.exportRows(after, limit)`              | sqlite        | Stored rows in rowid order from a resumable position (also `exportPages({ after })`, `export({ after })`, `getRows(ids)`, `sampleRows(n)`).    |
| `moveChunk(pair, op \| cursor, o)` / `pruneChunk`   | sqlite        | Bounded, resumable jobs: `copy`, `reconcile`, `verify`, `prune`. Each call runs pages until `budgetMs` and returns a JSON cursor until `done`. |
| `sampleCheck(pair, n)` / `compareSearches(a, b, …)` | sqlite / core | Spot checks: random rows of each side looked up on the other; the same searches on both (totals, top-N ids, facets).                           |

The worker wraps them as an index option and admin endpoints ([worker.md](worker.md#moving-shards)).

**Why rowid order matters.** A sqlite index orders "most recent" by rowid: the `rankWindow`, empty-query order and
the extrapolated totals all use it. `copy` reads the source in rowid order and upserts in that order, so the target
assigns its rowids in the same sequence and "newest" means the same on both copies. (The target's rowids have no
gaps: its extrapolated totals can be lower — more accurate — than the source's before a `refreshStats()`.)

Procedure (the source keeps serving throughout):

1. **Create the target** (an empty database; tables are created on first use) — mode `off`.
2. **Copy**: `moveChunk({ source, target }, 'copy')`, then again with the returned cursor until `done`. Idempotent:
   a resumed or repeated page rewrites the same documents (they keep their target rowids).
3. **Dual writes**: switch to mode `dual` (reads stay on `old`). From now on every write reaches both copies; a write
   that failed on the secondary throws (default) so the caller's retry — writes are idempotent — repairs both.
4. **Reconcile**: `moveChunk(pair, 'reconcile')` until done. The forward pass pages the source and writes documents
   the target lacks or holds with another body (writes made between the copy and step 3, in source order, so new
   documents land at the end); the backward pass pages the target and removes ids the source no longer has.
5. **Verify**: `moveChunk(pair, 'verify')` — the same two passes without writing: every id both ways, stored bodies
   compared byte for byte, an order-independent digest of (id, body) per side, and the target's document counter
   against its rows. `ok: true` is the proof. Writes during a verify can show up as differences: run it in a quiet
   moment or run reconcile + verify again. Then refresh `refreshStats()` / `refreshTerms()` on the target and, as a
   last look, `compareSearches(old, new, sampleRequests)`: exact totals, top ids and facets should match (estimated
   totals may differ, see above).
6. **Switch reads**: mode `dual` with `readFrom: 'new'` (writes still reach both, so step 7 can be undone), then mode
   `new`.
7. **Retire** the old copy after a quiet period. Rolling back before that: mode `off` — the old copy then lacks the
   writes made in mode `new`; run reconcile in the other direction (swap source and target) first.

Copy order versus dual-write order: copying before turning on dual writes (as above) keeps rowid order exact; turning
dual writes on first is also correct but documents written during the copy get target rowids before older documents
copied after them.

Cost: the copy reads every source row once and writes ≈ 3 + (indexed sort fields) rows per document on the target;
reconcile and verify read every row of both sides once more (plus the id lookups). Measured on a production move: 572k
documents copied in ≈ 11 minutes at 2,000 documents per call, then reconcile found 2 changed and 25 deleted-in-between
documents, verify 0 differences.

## Rebalancing (changing N)

Changing N moves documents: with `mod N` most documents change shard. Doubling is the cheap case: for N → 2N,
document `d` on shard `i` either stays on `i` or moves to `i + N` (because `h mod 2N ∈ {h mod N, h mod N + N}`), so
half of every shard moves and no shard receives documents from more than one source. The same holds for N → k × N:
new shard `j` takes its documents from old shard `j mod N` only. The shard-move pieces above do the work, with a
filter per pair:

```ts
const pairs = newShards.map((target, j) => ({
  source: oldShards[j % N],
  target,
  filter: (id: string) => shardOf(id, M) === j, // M = k × N
}));
const ix = new DualWriteIndex({ old: new ShardedIndex({ shards: oldShards, … }), new: new ShardedIndex({ shards: newShards, … }), mode: 'off' });
```

**Into 2N new databases** (simplest): copy every pair, `dual`, reconcile + verify every pair, switch reads, retire
the old databases. Every document is copied once; there is no moment where a search sees a document twice.

**In place** (old shards `0 … N-1` stay shards `0 … N-1`, only `N … 2N-1` are new): the pairs whose source and target
are the same shard need no copy, so only the moving half of each shard is copied. After the switch, prune each old
shard `i`: `pruneChunk(oldShards[i], (id) => shardOf(id, 2N) === i)` until done. Between the switch and the end of the
prune, shard `i` still holds documents that also live on `i + N`: searches can return them twice and count them twice.
Prune right after the switch (it only removes rows, 1,000 per statement), or prefer new databases when that window
matters. In dual mode, writes to a shard that is in both layouts run twice on it (idempotent, twice the rows written).

Shrinking (2N → N) means every target has several sources: export the old layout to R2 and ingest it into the new
one (the worker's `/export` + `/ingest`), with dual writes on during the load and a reconcile per new shard after it.

Consistent hashing (jump hash) would reduce movement for arbitrary N; it is not used because the doubling path is
simple and N is usually small.
