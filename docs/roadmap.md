# Roadmap

Planned, roughly in order. Contributions welcome — open an issue first for anything large.

- **Ranking boosts** — combine BM25 with a numeric field (recency, popularity): rerank each shard's top candidates
  with `score × boost(field)` so fresh or popular documents rise without a full sort.
- **Vector / hybrid add-on** — wrap any keyword index with Workers AI embeddings + Vectorize; run the keyword and
  vector queries in parallel and fuse with reciprocal rank fusion (`reciprocalRankFusion` is already in core).
  Facets and filters come from the keyword side; Vectorize metadata mirrors filterable fields for pre-filtering.
- **Disjunctive facets** — counts that ignore the facet's own filter, in the same round trip.
- **Geo filters** — radius / bounding box on a lat/lng pair (geohash keyword tokens + exact post-filter).
- **Global statistics for shards** — optional exact IDF across shards (see [sharding.md](sharding.md)).
- **Per-key index scopes and rate limits** in the worker.
- **Typo tolerance for the first letter** (a second candidate key on the vocabulary table).
- **`segments` backend** for 100M+ documents — immutable index segments in R2 ([design](segments-design.md)).
