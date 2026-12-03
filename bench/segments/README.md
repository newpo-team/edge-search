# Segments benchmark (remote)

Builds the synthetic job corpus (`bench/generator`) into segments on batch CPU containers, uploads them to R2 through a
benchmark Worker, and runs the 66-query suite against that Worker. Results: [docs/benchmarks.md](../../docs/benchmarks.md#segments-backend-r2).

Every name comes from the environment; nothing account-specific is committed.

```sh
# 0. names (defaults shown) and credentials
export ES_BENCH_WORKER=es-bench-segments ES_BENCH_BUCKET=es-bench-segments ES_BENCH_APP=es-bench-segments
export CLOUDFLARE_API_TOKEN=… CLOUDFLARE_ACCOUNT_ID=…
export ES_STORE_TOKEN=$(openssl rand -hex 24)

# 1. bucket + Worker (edit bucket_name in worker/wrangler.jsonc if you changed ES_BENCH_BUCKET)
npx wrangler r2 bucket create $ES_BENCH_BUCKET
(cd bench/segments/worker && npx wrangler deploy --name $ES_BENCH_WORKER && echo $ES_STORE_TOKEN | npx wrangler secret put BENCH_TOKEN --name $ES_BENCH_WORKER)
export ES_BENCH_URL=https://$ES_BENCH_WORKER.<your-subdomain>.workers.dev
# optional: a second deployment for uploads keeps Workers analytics (CPU per query class) free of upload traffic

# 2. build on Modal (one slice per container) and attach
npx esbuild bench/segments/build-entry.ts --bundle --platform=node --format=esm --target=node22 \
  --outfile=bench/segments/.dist/build.mjs --tsconfig=tsconfig.json
modal run bench/segments/modal_build.py --index s10x1m --total 10000000 --slices 10   # 10 segments of 1M
modal run bench/segments/modal_build.py --index s1x10m --total 10000000 --slices 1    # 1 segment of 10M
npx tsx bench/segments/attach.ts s10x1m bench/.local/segments/s10x1m.metas.json

# 3. run (≈ 20 min: 70 s pauses separate classes for analytics) and attribute CPU
npx tsx bench/segments/run.ts s10x1m 10m-s10x1m [opts JSON, e.g. '{"rankWindow":5000000}']
npx tsx bench/segments/cpu.ts bench/results/segments/10m-s10x1m.json

# 4. clean up: objects, bucket, Worker(s), Modal app
```

Cold = a fresh index object with no isolate cache and no Cache API (every page from R2); warm = the isolate page LRU +
the Cache API after one warm-up. Workers freezes timers during CPU work, so in-Worker times only count I/O waits; warm
latency is measured at the client (includes the network hop) and CPU time comes from Workers analytics.
