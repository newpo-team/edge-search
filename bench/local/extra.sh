#!/usr/bin/env bash
# Follow-up runs after pipeline.sh: rankWindow variants on the 5M layouts, then 100k / 1M re-measured with the final
# code (rebuilt into the layout-1 file), plus rows written for updates and deletes.
set -euo pipefail
cd "$(dirname "$0")/../.."
FILES=bench/.local/files.json
OUT=bench/results/local
REPS=${REPS:-5}
f() { python3 -c "import json,sys; d=json.load(open('$FILES')); print(','.join(d[k] for k in sys.argv[1:]))" "$@"; }
L1=$(f 1:0)
WPID=""
start_worker() {
  if curl -s -o /dev/null http://127.0.0.1:8787/; then echo "port 8787 busy"; exit 1; fi
  cd bench/worker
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
L4=$(f 4:0 4:1 4:2 4:3)
warm() { for p in ${1//,/ }; do cat "$p" > /dev/null; done; }
q() { npx tsx bench/run.ts --layout "$1" --queries --reps "$REPS" --out "$OUT/$2.json" "${@:3}" > /dev/null; echo "measured $2"; }

START_AT=${START_AT:-rw}
STEPS=(rw single b100k m100k writes b1m m1m)
run=0
for s in "${STEPS[@]}"; do
  [ "$s" = "$START_AT" ] && run=1
  [ $run = 1 ] || continue
  case $s in
    rw) warm "$L1"; start_worker; q 1 l1-5m-rw1m --rankWindow 1000000; stop_worker; warm "$L4"; start_worker; q 4 l4-5m-rw250k --rankWindow 250000; stop_worker ;;
    single) L2=$(f 2:0 2:1); warm "$(f 2:0)"; start_worker; q 2s l2s-5m; stop_worker; warm "$(f 4:0)"; start_worker; q 4s l4s-5m; q 4s l4s-5m-rw250k --rankWindow 250000; stop_worker ;;
    b100k) rm -f "$L1" "$L1-wal" "$L1-shm"; npx tsx bench/local/build.ts --files "$L1" --start 0 --count 100000 --maintain > "$OUT/build-l1-100k.json"; echo "built l1-100k" ;;
    m100k) warm "$L1"; start_worker; q 1 l1-100k; stop_worker ;;
    writes)
      start_worker
      curl -s -X POST "http://127.0.0.1:8787/load?layout=1&start=0&count=2000" > "$OUT/writes-update-2000.json"
      curl -s -X POST "http://127.0.0.1:8787/remove?layout=1&start=0&count=2000" > "$OUT/writes-delete-2000.json"
      curl -s -X POST "http://127.0.0.1:8787/load?layout=1&start=0&count=2000" > "$OUT/writes-reinsert-2000.json"
      echo "measured writes: $(cat $OUT/writes-update-2000.json) $(cat $OUT/writes-delete-2000.json)"
      stop_worker ;;
    b1m) npx tsx bench/local/build.ts --files "$L1" --start 100000 --count 900000 --maintain > "$OUT/build-l1-1m.json"; echo "built l1-1m" ;;
    m1m) warm "$L1"; start_worker; q 1 l1-1m; stop_worker ;;
  esac
done
echo "extra done"
