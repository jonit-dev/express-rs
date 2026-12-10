#!/usr/bin/env bash
# RX-03 AC-6: three workloads, express@5.3.0 (+ npm cors/compression) vs express-rs native.
# Same machine, same oha flags; prints a markdown table. Env: CONNS, DUR, RUNS, PORT.
set -euo pipefail
cd "$(dirname "$0")/.."
PORT=${PORT:-3918}; RUNS=${RUNS:-3}; DUR=${DUR:-10}; CONNS=${CONNS:-100}
OUT=$(mktemp -d); trap 'kill $(jobs -p) 2>/dev/null || true; rm -rf "$OUT"' EXIT
BASE="http://127.0.0.1:$PORT"
BODY='{"user":{"id":42,"name":"Ada","roles":["admin","dev"]},"items":[1,2,3,4,5,6,7,8]}'

npx napi build --platform --release >/dev/null 2>&1

oha_args() { # workload -> oha flags + URL
  case $1 in
    static) echo "$BASE/app.css" ;;
    json) echo "-m POST -T application/json -d $BODY $BASE/echo" ;;
    api) echo "-H accept-encoding:gzip -H origin:https://app.example $BASE/api/items/7" ;;
  esac
}

# Interleaved rounds (express, express-rs, express, ...) so machine load drift hits both alike.
for w in static json api; do
  for run in $(seq "$RUNS"); do
    for target in express express-rs; do
      TARGET=$target PORT=$PORT node bench/workloads-app.mjs $w >"$OUT/log" 2>&1 & pid=$!
      until grep -q ready "$OUT/log" 2>/dev/null; do sleep 0.1; done
      # shellcheck disable=SC2046
      oha -c 50 -z 2s --no-tui --output-format quiet $(oha_args $w) >/dev/null
      # shellcheck disable=SC2046
      oha -c "$CONNS" -z "${DUR}s" -w --no-tui --output-format json $(oha_args $w) >"$OUT/$w-$target-$run.json"
      kill $pid; wait $pid 2>/dev/null || true
    done
  done
done

node - "$OUT" "$RUNS" "$CONNS" "$DUR" <<'JS'
const fs = require('fs'), os = require('os'); const [dir, runs, conns, dur] = process.argv.slice(2)
const stat = (w, t) => {
  const js = Array.from({ length: runs }, (_, i) => JSON.parse(fs.readFileSync(`${dir}/${w}-${t}-${i + 1}.json`)))
  const med = (a) => a.sort((x, y) => x - y)[Math.floor(a.length / 2)]
  const bad = js.reduce((n, j) => n + Object.entries(j.statusCodeDistribution || {}).filter(([c]) => !c.startsWith('2')).reduce((a, [, v]) => a + v, 0) + Object.values(j.errorDistribution || {}).reduce((a, b) => a + b, 0), 0)
  return { rps: med(js.map((j) => j.summary.requestsPerSec)), p99: med(js.map((j) => j.latencyPercentiles.p99 * 1000)), bad }
}
console.log(`CPU: ${os.cpus()[0].model} (${os.cpus().length} threads), load ${os.loadavg()[0].toFixed(1)}; oha -c ${conns} -z ${dur}s, median of ${runs} runs\n`)
console.log('| Workload | express RPS | express-rs RPS | Ratio | p99 express → express-rs (ms) | non-2xx + errors |\n|---|---|---|---|---|---|')
const results = []
const names = { static: 'Static asset (3.1 KB CSS)', json: 'JSON POST echo', api: 'CORS + gzip + JSON + route' }
for (const w of ['static', 'json', 'api']) {
  const e = stat(w, 'express'), r = stat(w, 'express-rs')
  results.push({ key: w, name: names[w], express: { rps: e.rps, p99Ms: e.p99, errors: e.bad }, expressRs: { rps: r.rps, p99Ms: r.p99, errors: r.bad } })
  console.log(`| ${names[w]} | ${Math.round(e.rps)} | ${Math.round(r.rps)} | ${(r.rps / e.rps).toFixed(2)}x | ${e.p99.toFixed(1)} → ${r.p99.toFixed(1)} | ${e.bad} / ${r.bad} |`)
}
require('./bench/result.js').writeResult('workloads', 'bench/workloads.sh', {
  oha: { connections: +conns, durationSec: +dur, runs: +runs, flags: `-c ${conns} -z ${dur}s -w`, aggregate: 'median' },
  workloads: results,
})
JS
