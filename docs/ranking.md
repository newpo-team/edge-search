# Ranking boosts and geo search

## Boosts

Boosts multiply the BM25 score of a text query:

```
score = bm25 × recency(date) × Π (1 + min(max, factor × modifier(value)))
```

Declare defaults in the schema (applied to every text query) and override or disable them per request:

```ts
const schema: SearchSchema<Job> = {
  id: 'id',
  fields: { title: { weight: 6 }, company: { weight: 4 }, description: { weight: 1 } },
  sortable: ['posted_day', 'sponsor_score'], // boost fields must be sortable
  ranking: {
    recency: { field: 'posted_day', unit: 'days', scale: 14, weight: 0.3 },
    numeric: [{ field: 'sponsor_score', factor: 0.15, max: 0.45 }],
  },
};

await index.search({ q: 'registered nurse' }); // schema boosts
await index.search({ q: 'registered nurse', boost: false }); // plain BM25
await index.search({ q: 'nurse', boost: { recency: { field: 'posted_day', unit: 'days', scale: 3 } } });
```

### Recency

| Option   | Default       | Meaning                                                                                                |
| -------- | ------------- | ------------------------------------------------------------------------------------------------------ |
| `field`  | —             | numeric sortable date field, in any unit (epoch ms, seconds, days)                                     |
| `origin` | now in `unit` | the reference time ("now"); set it explicitly for reproducible results or a non-epoch unit             |
| `unit`   | `'ms'`        | unit of the field when `origin` is omitted: `'ms'`, `'s'` or `'days'` (since 1970-01-01)               |
| `scale`  | —             | age (field units, after `offset`) at which the curve reaches `decay`                                   |
| `offset` | 0             | age that counts as fresh (no decay)                                                                    |
| `decay`  | 0.5           | curve value at `offset + scale`                                                                        |
| `curve`  | `'exp'`       | `'exp'`, `'gauss'` (flat start, steep later) or `'linear'` (reaches 0 at `scale / (1 − decay)`)        |
| `weight` | 0.5           | multiplier = `1 − weight + weight × curve(age)`: the oldest documents keep `1 − weight` of their score |

Documents without a value count as oldest.

**How strong?** BM25 already orders by text match, and recency should only break near-ties. FTS5's BM25 (sqlite
backend) saturates field weights: an exact title match typically scores 1.5–2× a passing mention, so a recency
weight of 0.5 (old documents halved) can flip such pairs. **Use `weight` ≤ 0.3** when an older exact match must keep
beating a fresh partial match; the contract tests check that at 0.3.

### Numeric boosts

`{ field, factor = 1, modifier = 'none' | 'log1p' | 'sqrt', max = 1 }` → multiplier `1 + min(max, factor ×
modifier(value))`. Negative or missing values count as 0. `max` caps the effect (default: at most ×2); `log1p`
tames heavy-tailed values such as view counts.

### Paging boosted results

Cursors are exact for boosted queries: a cursor records the boosted score and a per-shard tie-break, the time the
recency boost was computed at (so a default "now" origin doesn't drift between pages), and — on sqlite shards — the
re-scoring window. Paging therefore walks a fixed ordering. On sqlite shards that ordering covers the re-scored
candidates (`depth` per shard): once they are used up the response's `cursor` is null, so a walk returns at most
`shards × depth` hits — raise `ranking.depth` if users page further (e.g. 4 shards × 250 = 1,000).

### How each backend applies them

- **memory**: exactly, over every match.
- **sqlite**: FTS5 returns the top `depth` BM25 candidates (default 200 per shard, at least the requested page end),
  which are re-scored in JS with the boost columns read in the same statement. A document outside the top `depth` by
  BM25 cannot be lifted into the results, which is what keeps the cost bounded (≈ `depth` extra rows read per
  query). Raise `ranking.depth` (max 2,000) for stronger boosts. Measured at 100k postings: +0–3 ms per query in-process; on
  D1 ≈ 2 × `depth` extra rows read (≈ +400 rows, ≈ +$0.40 per million queries per shard) plus transferring the
  candidates' stored documents (≈ `depth` × document size) from D1 to the Worker. Works with `rankWindow` (candidates come from the
  window) and with cursors (paging stays within the re-scored candidates).
- **sharded**: each shard re-scores its candidates; boosted scores merge like plain ones.

Boosts apply to text queries in relevance order only. With `sort`, or an empty query, results follow the sort /
insertion order — sort by the date field for a "newest first" listing.

## Geo: radius filter and distance sort

```ts
const schema = { /* … */ geo: { lat: 'lat', lng: 'lng' } }; // numeric fields in degrees

const r = await index.search({
  q: 'registered nurse',
  near: { lat: 29.76, lng: -95.37, radiusKm: 40 }, // only documents within 40 km
  sort: [{ field: '_distance' }], // optional: nearest first
});
r.hits[0].distanceKm; // 3.2
```

State and city filters stay ordinary keyword filters (`filters: { state: 'TX' }`); `near` is for "within N km".

**Index-friendly in SQLite.** Each document's point is indexed as geohash cells at precisions 1–6 (≈ 5,000 km down
to ≈ 1.2 km cells) — six keyword tokens in its FTS row. A query picks the finest precision whose cells cover the
circle's bounding box with ≤ 16 cells and adds `kw : (cell OR …)` to the FTS5 MATCH, so the candidate set is
narrowed inside the index; the exact radius is then checked on two numeric columns. Cost: ≈ +80 bytes per document
(+4.5% for the benchmark posting), no extra rows written; a query reads roughly the candidates in the covering cells.
Circles wider than ≈ half the globe skip the cell pre-filter.

**Nearest first** (`sort: [{ field: '_distance' }]`) on a broad query (more matches than the window) sorts only the
matches inside a smaller circle whose area should hold about three pages, estimated from the match count over the
whole radius (a cursor page starts it at the cursor's distance), with that circle's finer cell pre-filter. A full page
from it is exact, since everything outside is farther; a short page widens the circle once (×4 area), then falls back
to sorting every match. Measured on a local 700k-document shard: a city with ≈ 12k postings in 40 km went from
39.6k to 7.8k rows read (61 → 23 ms), five cursor pages from 198k to 43k rows, and a 150k-match radius that used to
be sorted within the window only (`sortExact: false`) is now exact at ≈ 12k rows.

**Distance** uses the equirectangular approximation around the query point (error < 0.5% within 500 km at mid
latitudes) in both backends, evaluated in plain SQL arithmetic (no math extension needed on D1).

Adding `geo` to an existing sqlite index needs a reindex (`onSchemaChange: 'reindex'`), because the cell tokens live
in the FTS index.

**Limitations**: one point per document (index each location of a multi-location posting as its own document, or
pick the primary one); circles crossing the antimeridian or a pole are covered approximately.

## Relevance

`pnpm relevance` checks both features (see [relevance.md](relevance.md#boosts-and-geo)): mild boosts must not cost more
than 0.05 NDCG@10 on the date-agnostic judged set, must improve a freshness / sponsorship intent set, and `near` must
return exactly the in-radius documents.
