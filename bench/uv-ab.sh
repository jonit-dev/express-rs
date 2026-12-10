#!/usr/bin/env bash
# RX-21 smoke A/B: hello (GET /users/:id?q=x, fresh JSON per request) on the uv lane vs the Tokio lane vs Express,
# interleaved, order rotated each round, unpinned and server pinned to one core. Prints medians and paired ratios.
# Smoke numbers: the machine is shared. Needs a release .node (a debug build is refused).
# Env: ROUNDS (5), DUR (5), CONNS (100), PORT (3921), SERVER_CPU (0), OHA_CPUS (16-23).
set -euo pipefail
cd "$(dirname "$0")/.."
ROUNDS=${ROUNDS:-5}; DUR=${DUR:-5}; CONNS=${CONNS:-100}; PORT=${PORT:-3921}; SERVER_CPU=${SERVER_CPU:-0}; OHA_CPUS=${OHA_CPUS:-16-23}
if [ -n "$(find . -maxdepth 1 -name '*.node' -size +20M)" ]; then echo "debug .node: run npm run build" >&2; exit 1; fi
OUT=$(mktemp -d); PID=""
stop() { [ -n "$PID" ] || return 0; kill -- -"$PID" 2>/dev/null || true; while kill -0 -- -"$PID" 2>/dev/null; do sleep 0.05; done; PID=""; }
trap 'stop; rm -rf "$OUT"' EXIT
SNAP=$OUT/snap; mkdir -p "$SNAP"
cp -r lib index.js package.json "$SNAP"/; ln -s "$PWD/node_modules" "$SNAP/node_modules"; cp ./*.node "$SNAP"/
cat >"$SNAP/hello.cjs" <<'JS'
const target = process.env.TARGET // express | tokio | uv
const express = require(target === 'express' ? 'express' : './lib/express.js')
const app = express()
app[Symbol.for('express-rs.lane')] = target === 'uv' ? 'uv' : 'tokio'
let hits = 0
app.get('/users/:id', (req, res) => res.json({ id: req.params.id, q: req.query.q, n: ++hits }))
app.listen(Number(process.env.PORT), '127.0.0.1')
JS
up() { (exec 3<>/dev/tcp/127.0.0.1/"$PORT") 2>/dev/null; }
run() { # run <target> <pin|free> -> prints req/s
  local pre=(); [ "$2" = pin ] && pre=(taskset -c "$SERVER_CPU")
  TARGET=$1 PORT=$PORT setsid "${pre[@]}" node "$SNAP/hello.cjs" >"$OUT/log" 2>&1 & PID=$!
  until up; do kill -0 "$PID" 2>/dev/null || { cat "$OUT/log" >&2; exit 1; }; sleep 0.1; done
  local u="http://127.0.0.1:$PORT/users/42?q=x"
  taskset -c "$OHA_CPUS" oha -c "$CONNS" -z 1s --no-tui --output-format quiet "$u" >/dev/null
  taskset -c "$OHA_CPUS" oha -c "$CONNS" -z "${DUR}s" --no-tui --output-format json "$u" |
    node -e 'const r=JSON.parse(require("fs").readFileSync(0,"utf8"))
      const bad = Object.keys(r.statusCodeDistribution).some((k) => k !== "200") || Object.keys(r.errorDistribution ?? {}).some((k) => !/deadline/.test(k))
      if (bad) console.error("WARN non-200 or errors", r.statusCodeDistribution, r.errorDistribution)
      console.log(r.summary.requestsPerSec.toFixed(0))'
  stop
}
TARGETS=(express tokio uv)
for mode in free pin; do
  : >"$OUT/$mode.tsv"
  for round in $(seq "$ROUNDS"); do
    row=""; shift_by=$(( (round - 1) % 3 ))
    declare -A rps=()
    for i in 0 1 2; do t=${TARGETS[$(( (i + shift_by) % 3 ))]}; rps[$t]=$(run "$t" "$mode"); done
    echo "round $round $mode express=${rps[express]} tokio=${rps[tokio]} uv=${rps[uv]}" >&2
    printf '%s\t%s\t%s\n' "${rps[express]}" "${rps[tokio]}" "${rps[uv]}" >>"$OUT/$mode.tsv"
  done
  echo "== hello, $mode ($ROUNDS rounds, -c $CONNS, ${DUR}s, smoke) =="
  node -e '
    const rows = require("fs").readFileSync(process.argv[1], "utf8").trim().split("\n").map((l) => l.split("\t").map(Number))
    const med = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]
    const col = (i) => rows.map((r) => r[i])
    const ratio = (n, d) => med(rows.map((r) => r[n] / r[d])).toFixed(2)
    console.log(`median req/s  express ${med(col(0))}  tokio ${med(col(1))}  uv ${med(col(2))}`)
    console.log(`paired median tokio/express ${ratio(1, 0)}x  uv/express ${ratio(2, 0)}x  uv/tokio ${ratio(2, 1)}x`)
  ' "$OUT/$mode.tsv"
done
