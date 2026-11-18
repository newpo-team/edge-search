#!/usr/bin/env bash
# rankWindow on one 2.5M-document shard (after the rowid CAST fix).
set -euo pipefail
cd "$(dirname "$0")/../.."
F=$(python3 -c "import json; print(json.load(open('bench/.local/files.json'))['2:0'])")
cat "$F" > /dev/null
cd bench/worker
npx wrangler deploy --dry-run --config wrangler.local.jsonc --outdir ../.local/bundle > /dev/null 2>&1
setsid npx wrangler dev ../.local/bundle/index.js --no-bundle --config wrangler.local.jsonc --persist-to ../.local/wrangler --port 8787 --ip 127.0.0.1 > ../.local/dev.log 2>&1 &
WPID=$!
cd ../..
trap 'kill -- -$WPID 2>/dev/null || true' EXIT
for i in $(seq 1 120); do curl -sf -o /dev/null "http://127.0.0.1:8787/stats?layout=1" && break; sleep 1; done
npx tsx bench/run.ts --layout 2s --queries --reps 5 --rankWindow 500000 --out bench/results/local/l2s-5m-rw500k.json > /dev/null
echo "measured l2s-5m-rw500k"
