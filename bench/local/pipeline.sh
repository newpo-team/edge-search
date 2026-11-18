#!/usr/bin/env bash
# Local benchmark pipeline (free): builds shards with node:sqlite into wrangler dev's local D1 files, then queries
# them through the bench Worker running in workerd (real D1 row counters). One heavy step at a time.
#   bench/local/pipeline.sh            (needs bench/.local/files.json from identify.ts)
set -euo pipefail
cd "$(dirname "$0")/../.."
FILES=bench/.local/files.json
OUT=bench/results/local
REPS=${REPS:-5}
mkdir -p "$OUT"
f() { python3 -c "import json,sys; d=json.load(open('$FILES')); print(','.join(d[k] for k in sys.argv[1:]))" "$@"; }
L1=$(f 1:0); L2=$(f 2:0 2:1); L4=$(f 4:0 4:1 4:2 4:3)

WPID=""
start_worker() {
  if curl -s -o /dev/null http://127.0.0.1:8787/; then echo "port 8787 busy — stop the other worker first"; exit 1; fi
  # setsid as the direct child: $! is the leader of a new process group, so stop_worker can kill wrangler + workerd.
  cd bench/worker
  # Freeze the code under test: bundle once, then serve the bundle (source edits can't reload it mid-run).
  npx wrangler deploy --dry-run --config wrangler.local.jsonc --outdir ../.local/bundle > /dev/null 2>&1
  setsid npx wrangler dev ../.local/bundle/index.js --no-bundle --config wrangler.local.jsonc --persist-to ../.local/wrangler --port 8787 --ip 127.0.0.1 > ../.local/dev.log 2>&1 &
  WPID=$!
  cd ../..
  for i in $(seq 1 120); do curl -sf -o /dev/null "http://127.0.0.1:8787/stats?layout=1" && return 0; sleep 1; done
  echo "worker did not start"; exit 1
}
stop_worker() {
  if [ -n "$WPID" ]; then kill -- -"$WPID" 2>/dev/null || true; wait "$WPID" 2>/dev/null || true; WPID=""; fi
  for i in $(seq 1 20); do curl -s -o /dev/null http://127.0.0.1:8787/ || return 0; sleep 1; done
  echo "worker still running after stop"; exit 1
}
trap stop_worker EXIT

warm() { for p in ${1//,/ }; do cat "$p" > /dev/null; done; } # page cache: same state for every run (slow disks)
measure() { # layout label
  case $1 in 1) warm "$L1" ;; 2) warm "$L2" ;; 4) warm "$L4" ;; esac
  start_worker
  npx tsx bench/run.ts --layout "$1" --queries --reps "$REPS" --out "$OUT/$2.json" > /dev/null
  echo "measured $2"
  stop_worker
}
build() { # files start count label
  npx tsx bench/local/build.ts --files "$1" --start "$2" --count "$3" --maintain > "$OUT/build-$4.json"
  echo "built $4: $(head -c 200 "$OUT/build-$4.json")"
}

# Steps in order; START_AT=<step> resumes (e.g. START_AT=m-l1-100k after a crash).
STEPS=(clean b-l1-100k m-l1-100k b-l1-1m m-l1-1m b-l1-5m m-l1-5m b-l2-5m m-l2-5m b-l4-5m m-l4-5m)
START_AT=${START_AT:-clean}
run=0
for s in "${STEPS[@]}"; do
  [ "$s" = "$START_AT" ] && run=1
  [ $run = 1 ] || continue
  case $s in
    clean) for p in ${L1//,/ } ${L2//,/ } ${L4//,/ }; do rm -f "$p" "$p-wal" "$p-shm"; done ;;
    b-l1-100k) build "$L1" 0 100000 l1-100k ;;
    m-l1-100k) measure 1 l1-100k ;;
    b-l1-1m) build "$L1" 100000 900000 l1-1m ;;
    m-l1-1m) measure 1 l1-1m ;;
    b-l1-5m) build "$L1" 1000000 4000000 l1-5m ;;
    m-l1-5m) measure 1 l1-5m ;;
    b-l2-5m) build "$L2" 0 5000000 l2-5m ;;
    m-l2-5m) measure 2 l2-5m ;;
    b-l4-5m) build "$L4" 0 5000000 l4-5m ;;
    m-l4-5m) measure 4 l4-5m ;;
  esac
done
echo "pipeline done"
