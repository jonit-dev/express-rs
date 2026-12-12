#!/usr/bin/env bash
# RX-06: user-space instructions and cycles per request on the V8 thread, per build. Instruction counts do not move
# with machine load, so they separate small CPU wins that RPS cannot on a shared machine. Linux, `perf stat`.
# Usage: bench/gc-instr.sh <rounds> <label=dir>...   dir: snapshot of lib/ + index.js + the release .node
# Env: PORT (3960), N (100000 requests per run), CONNS (50). Order rotates each round. Run under the bench lock.
set -euo pipefail
cd "$(dirname "$0")/.."
ROUNDS=$1; shift; PORT=${PORT:-3960}; N=${N:-100000}; CONNS=${CONNS:-50}
LABELS=(); DIRS=()
for t in "$@"; do LABELS+=("${t%%=*}"); DIRS+=("${t#*=}"); done
COUNT=${#LABELS[@]}; OUT=$(mktemp -d); URL="http://127.0.0.1:$PORT/users/42?x=1"
trap 'kill $(jobs -p) 2>/dev/null || true; rm -rf "$OUT"' EXIT
for round in $(seq "$ROUNDS"); do
  for i in $(seq 0 $((COUNT - 1))); do
    k=$(((i + round - 1) % COUNT))
    EXPRESS_RS_DIR=${DIRS[$k]} PORT=$PORT node bench/gc-app.mjs shim >"$OUT/app.log" 2>&1 & pid=$!
    until grep -q ready "$OUT/app.log"; do sleep 0.1; done
    oha -c "$CONNS" -n 20000 --no-tui --output-format quiet "$URL" >/dev/null
    kill -USR2 $pid; sleep 0.2
    # perf stat counts the V8 thread (-t) for as long as the oha workload runs.
    perf stat -e instructions:u,cycles:u -t $pid -x, -o "$OUT/perf.txt" -- \
      oha -c "$CONNS" -n "$N" --no-tui --output-format quiet "$URL" >/dev/null
    kill -INT $pid; wait $pid 2>/dev/null || true
    node - "$OUT" "${LABELS[$k]}" "$round" <<'JS'
const fs = require('fs'); const [dir, label, round] = process.argv.slice(2)
const calls = JSON.parse(fs.readFileSync(`${dir}/app.log`, 'utf8').trim().split('\n').pop()).jsCalls
const count = (ev) => Number(fs.readFileSync(`${dir}/perf.txt`, 'utf8').split('\n').find((l) => l.includes(ev)).split(',')[0])
console.log(`round ${round} ${label}: requests ${calls} instr/req ${Math.round(count('instructions') / calls)} cycles/req ${Math.round(count('cycles') / calls)}`)
JS
  done
done
