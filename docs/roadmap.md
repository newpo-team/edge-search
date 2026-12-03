# Roadmap

Planned, roughly in order. Contributions welcome — open an issue first for anything large.

- ~~**Vector / hybrid add-on**~~ — done: [`@edge-search/hybrid`](hybrid.md). Next for it: multimodal (image /
  video) inputs in the Workers AI embedder, cursors stable under writes, an optional reranker over the fused top-k.
- **Disjunctive facets** — counts that ignore the facet's own filter, in the same round trip.
- **Multi-point geo** (several locations per document) and polygon filters.
- **Global statistics for shards** — optional exact IDF across shards (see [sharding.md](sharding.md)).
- **Per-key index scopes and rate limits** in the worker.
- **Typo tolerance for the first letter** (a second candidate key on the vocabulary table).
- **`segments` backend** for 100M+ documents — immutable index segments in R2 ([design](segments-design.md)).
