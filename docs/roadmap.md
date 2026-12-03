# Roadmap

Planned, roughly in order. Contributions welcome — open an issue first for anything large.

- ~~**Vector / hybrid add-on**~~ — done: [`@edge-search/hybrid`](hybrid.md). Next for it: multimodal (image /
  video) inputs in the Workers AI embedder, cursors stable under writes, an optional reranker over the fused top-k.
- **Multi-point geo** (several locations per document) and polygon filters.
- **Exact group counts for collapse on sqlite** — count each shown group's members with its keyword token (bounded
  per group) instead of counting within the candidate window.
- **Global statistics for shards** — optional exact IDF across shards (see [sharding.md](sharding.md)).
- **`segments`**: sort by a numeric field by walking its trie buckets in value order (instead of scanning matches up
  to `sortScanLimit`); postings-level merges (no re-analysis); a Durable Object write buffer for high-rate small writes.
