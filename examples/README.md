# Examples

| Example                                | Backend                        | What it shows                                                                                  |
| -------------------------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------- |
| [`memory-directory`](memory-directory) | memory                         | A few thousand listings built from D1, versioned gzip snapshot in R2, highlights and facets    |
| [`d1-jobs`](d1-jobs)                   | sqlite on D1                   | A job board: typeahead vs submitted search, filters, ranges, facets, cursors, maintenance cron |
| [`search-service`](search-service)     | worker + Durable Object shards | A deployable search service and a second Worker calling it over a service binding              |
| [`video-clips`](video-clips)           | hybrid on D1 + Vectorize       | A video clip library: per-user semantic + keyword search over transcripts and captions         |

Each example is a Worker: `pnpm --filter @edge-search/example-<name> dev` after filling in the binding ids in its
`wrangler.jsonc`.
