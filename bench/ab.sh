#!/usr/bin/env bash
# Interleaved A/B of express-rs builds on one workload (RX-23). Each target is `label=dir@lane`: dir is a snapshot
# (lib/ + index.js + the release .node + a node_modules link), lane is tokio or uv (`@express`: real express, dir unused,
# for the 1-core "not slower than express" gate). The target order rotates each
# round; the output shows medians and the median of same-round ratios against the first target.
# Usage: bench/ab.sh <hello|hello-pure|routes-pure|json-post|json-post-validate|api|dynamic-gzip|dynamic-br|static|realistic-stack> <label=dir@lane>...
# Env: ROUNDS (5), DUR (5), CONNS (100), PORT (3931), MODE (free|pin|both, default both), SERVER_CPU (0), OHA_CPUS (16-23).
# Smoke numbers: the machine is shared. A snapshot holding a debug .node (over 20 MB) is refused.
set -euo pipefail
cd "$(dirname "$0")/.."
WORKLOAD=$1; shift
ROUNDS=${ROUNDS:-5}; DUR=${DUR:-5}; CONNS=${CONNS:-100}; PORT=${PORT:-3931}; MODE=${MODE:-both}; SERVER_CPU=${SERVER_CPU:-0}; OHA_CPUS=${OHA_CPUS:-16-23}
LABELS=(); DIRS=(); LANES=()
for t in "$@"; do LABELS+=("${t%%=*}"); rest=${t#*=}; DIRS+=("${rest%@*}"); LANES+=("${rest##*@}"); done
N=${#LABELS[@]}
for d in "${DIRS[@]}"; do
  if [ -n "$(find "$d" -maxdepth 1 -name '*.node' -size +20M)" ]; then echo "debug .node in $d" >&2; exit 1; fi
done
BASE="http://127.0.0.1:$PORT"
BODY='{"user":{"id":42,"name":"Ada","roles":["admin","dev"]},"items":[1,2,3,4,5,6,7,8]}'
case $WORKLOAD in
  hello) ARGS=("$BASE/users/42?q=x") ;;
  hello-pure) ARGS=("$BASE/users/42?q=x") ;;
  routes-pure) ARGS=("$BASE/r987/42") ;;
  json-post) ARGS=(-m POST -T application/json -d "$BODY" -H origin:https://app.example "$BASE/orders") ;;
  json-post-validate) ARGS=(-m POST -T application/json -d '{"name":"widget","qty":3,"tags":["a","b"]}' "$BASE/orders-v") ;;
  api) ARGS=(-H origin:https://app.example -H accept-encoding:gzip "$BASE/api/items/7") ;;
  dynamic-gzip) ARGS=(-H accept-encoding:gzip "$BASE/dyn/7") ;;
  dynamic-br) ARGS=(-H accept-encoding:br "$BASE/dyn/7") ;;
  static) ARGS=(-H accept-encoding:br "$BASE/app.css") ;;
  realistic-stack) ARGS=(-H cookie:sid=abc -H origin:https://app.example "$BASE/api/items/7") ;;
  *) echo "unknown workload $WORKLOAD" >&2; exit 1 ;;
esac
APP=$WORKLOAD; [ "$WORKLOAD" = static ] && APP=static-br
OUT=$(mktemp -d); PID=""
up() { (exec 3<>/dev/tcp/127.0.0.1/"$PORT") 2>/dev/null; }
# stop: kill the process group, then wait until it is gone and the port is closed, so the next target can bind.
stop() {
  [ -n "$PID" ] || return 0
  kill -- -"$PID" 2>/dev/null || true
  while kill -0 -- -"$PID" 2>/dev/null; do sleep 0.05; done
  while up; do sleep 0.05; done
  PID=""
}
trap 'stop; rm -rf "$OUT"' EXIT
if up; then echo "port $PORT is already in use" >&2; exit 1; fi
run() { # run <index> <pin|free> -> prints "req/s p99-ms"
  local pre=(); [ "$2" = pin ] && pre=(taskset -c "$SERVER_CPU")
  local target=express-rs; [ "${LANES[$1]}" = express ] && target=express
  TARGET=$target LANE=${LANES[$1]} EXPRESS_RS_DIR=${DIRS[$1]} PORT=$PORT \
    setsid "${pre[@]}" node bench/workloads-app.mjs "$APP" >"$OUT/log" 2>&1 & PID=$!
  until up; do kill -0 "$PID" 2>/dev/null || { cat "$OUT/log" >&2; exit 1; }; sleep 0.1; done
  taskset -c "$OHA_CPUS" oha -c "$CONNS" -z 1s --no-tui --output-format quiet "${ARGS[@]}" >/dev/null
  local res
  res=$(taskset -c "$OHA_CPUS" oha -c "$CONNS" -z "${DUR}s" --no-tui --output-format json "${ARGS[@]}" |
    node -e 'const r=JSON.parse(require("fs").readFileSync(0,"utf8"))
      const bad = Object.keys(r.statusCodeDistribution).some((k) => !k.startsWith("2")) || Object.keys(r.errorDistribution ?? {}).some((k) => !/deadline/.test(k))
      if (bad) console.error("WARN non-2xx or errors", r.statusCodeDistribution, r.errorDistribution)
      console.log(r.summary.requestsPerSec.toFixed(0), (r.latencyPercentiles.p99 * 1000).toFixed(2))')
  stop # before printing: the caller starts the next server as soon as it has read the result
  echo "$res"
}
modes=(free pin); [ "$MODE" = both ] || modes=("$MODE")
for mode in "${modes[@]}"; do
  : >"$OUT/$mode.tsv"
  for round in $(seq "$ROUNDS"); do
    declare -A rps=() p99=()
    for i in $(seq 0 $((N - 1))); do
      k=$(( (i + round - 1) % N )); read -r rps[$k] p99[$k] < <(run "$k" "$mode")
    done
    line="round $round $mode"; row=""
    for k in $(seq 0 $((N - 1))); do line+=" ${LABELS[$k]}=${rps[$k]}"; row+="${rps[$k]}"$'\t'"${p99[$k]}"$'\t'; done
    echo "$line" >&2; echo "$row" >>"$OUT/$mode.tsv"
  done
  echo "== $WORKLOAD, $mode ($ROUNDS rounds, -c $CONNS, ${DUR}s, smoke, load $(cut -d' ' -f1 /proc/loadavg)) =="
  node -e '
    const [file, labels] = [process.argv[1], process.argv[2].split(",")]
    const rows = require("fs").readFileSync(file, "utf8").trim().split("\n").map((l) => l.trim().split("\t").map(Number))
    const med = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]
    const col = (i) => rows.map((r) => r[i * 2])
    console.log("median req/s  " + labels.map((l, i) => `${l} ${med(col(i))}`).join("  "))
    console.log("median p99 ms " + labels.map((l, i) => `${l} ${med(rows.map((r) => r[i * 2 + 1]))}`).join("  "))
    console.log("paired vs " + labels[0] + "  " + labels.slice(1).map((l, i) => `${l} ${med(rows.map((r) => r[(i + 1) * 2] / r[0])).toFixed(3)}x`).join("  "))
  ' "$OUT/$mode.tsv" "$(IFS=,; echo "${LABELS[*]}")"
done
