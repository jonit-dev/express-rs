#!/usr/bin/env bash
# CPU time per request, interleaved A/B (RX-22). Same targets and workloads as bench/ab.sh, but the metric is the
# server's user+sys CPU microseconds per request (from /proc), which stays steady on a shared machine where
# req/s does not. At 1 core the server is CPU-bound, so req/s ~ 1 / (CPU per request).
# Usage: bench/cpu-ab.sh <workload> <label=dir@lane>...   Env: ROUNDS (7), REQS (60000), CONNS (50), PORT (3931),
# SERVER_CPU (0), OHA_CPUS (16-23). Output: median us/request per target and the median same-round ratio vs the first.
set -euo pipefail
cd "$(dirname "$0")/.."
WORKLOAD=$1; shift
ROUNDS=${ROUNDS:-7}; REQS=${REQS:-60000}; CONNS=${CONNS:-50}; PORT=${PORT:-3931}; SERVER_CPU=${SERVER_CPU:-0}; OHA_CPUS=${OHA_CPUS:-16-23}
LABELS=(); DIRS=(); LANES=()
for t in "$@"; do LABELS+=("${t%%=*}"); rest=${t#*=}; DIRS+=("${rest%@*}"); LANES+=("${rest##*@}"); done
N=${#LABELS[@]}
BASE="http://127.0.0.1:$PORT"
case $WORKLOAD in
  hello) ARGS=("$BASE/users/42?q=x") ;;
  realistic-stack) ARGS=(-H cookie:sid=abc -H origin:https://app.example "$BASE/api/items/7") ;;
  api) ARGS=(-H origin:https://app.example -H accept-encoding:gzip "$BASE/api/items/7") ;;
  *) echo "unknown workload $WORKLOAD" >&2; exit 1 ;;
esac
OUT=$(mktemp -d); PID=""
up() { (exec 3<>/dev/tcp/127.0.0.1/"$PORT") 2>/dev/null; }
stop() {
  [ -n "$PID" ] || return 0
  kill -- -"$PID" 2>/dev/null || true
  while kill -0 -- -"$PID" 2>/dev/null; do sleep 0.05; done
  while up; do sleep 0.05; done
  PID=""
}
trap 'stop; rm -rf "$OUT"' EXIT
if up; then echo "port $PORT is already in use" >&2; exit 1; fi
ticks() { awk '{print $14 + $15}' "/proc/$PID/stat"; }
run() { # run <index> -> prints microseconds of server CPU per request
  local target=express-rs; [ "${LANES[$1]}" = express ] && target=express
  TARGET=$target LANE=${LANES[$1]} EXPRESS_RS_DIR=${DIRS[$1]} PORT=$PORT \
    setsid taskset -c "$SERVER_CPU" node bench/workloads-app.mjs "$WORKLOAD" >"$OUT/log" 2>&1 & PID=$!
  until up; do kill -0 "$PID" 2>/dev/null || { cat "$OUT/log" >&2; exit 1; }; sleep 0.1; done
  taskset -c "$OHA_CPUS" oha -c "$CONNS" -n 20000 --no-tui --output-format quiet "${ARGS[@]}" >/dev/null
  local t0 t1
  t0=$(ticks)
  taskset -c "$OHA_CPUS" oha -c "$CONNS" -n "$REQS" --no-tui --output-format quiet "${ARGS[@]}" >/dev/null
  t1=$(ticks)
  stop
  echo $(( (t1 - t0) * 10000000 / REQS )) | awk '{printf "%.2f\n", $1 / 1000}' # ticks are 10 ms
}
: >"$OUT/rows.tsv"
for round in $(seq "$ROUNDS"); do
  declare -A us=()
  for i in $(seq 0 $((N - 1))); do k=$(( (i + round - 1) % N )); us[$k]=$(run "$k"); done
  line="round $round"; row=""
  for k in $(seq 0 $((N - 1))); do line+=" ${LABELS[$k]}=${us[$k]}"; row+="${us[$k]}"$'\t'; done
  echo "$line" >&2; echo "$row" >>"$OUT/rows.tsv"
done
echo "== $WORKLOAD, CPU us/request ($ROUNDS rounds, $REQS req, -c $CONNS, server cpu $SERVER_CPU, load $(cut -d' ' -f1 /proc/loadavg)) =="
node -e '
  const labels = process.argv[2].split(",")
  const rows = require("fs").readFileSync(process.argv[1], "utf8").trim().split("\n").map((l) => l.trim().split("\t").map(Number))
  const med = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]
  console.log("median us/req " + labels.map((l, i) => `${l} ${med(rows.map((r) => r[i])).toFixed(2)}`).join("  "))
  console.log("speed vs " + labels[0] + " (>1 faster) " + labels.slice(1).map((l, i) => `${l} ${med(rows.map((r) => r[0] / r[i + 1])).toFixed(3)}x`).join("  "))
' "$OUT/rows.tsv" "$(IFS=,; echo "${LABELS[*]}")"
