# @edge-search/worker

A ready-to-deploy search Worker: HTTP API with API keys, service-binding RPC, D1 / Durable Object / memory index
layouts, R2-staged bulk ingestion through Queues, R2 exports for backups, and a maintenance cron.

```sh
cp node_modules/@edge-search/worker/wrangler.example.jsonc wrangler.jsonc   # set bindings + SEARCH_CONFIG
wrangler secret put SEARCH_ADMIN_KEYS && wrangler secret put SEARCH_KEYS
wrangler deploy
curl -H "authorization: Bearer $KEY" "https://<worker>/v1/indexes/jobs/search?q=nurse&facets=state"
```

Docs: [worker](../../docs/worker.md), [API](../../docs/api.md).
