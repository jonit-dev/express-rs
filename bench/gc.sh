#!/usr/bin/env bash
# RX-06: GC events and pause per 100k requests, plus RPS and p99. Usage: bench/gc.sh [shim|rust-only]
# Env: EXPRESS_RS_DIR (snapshot of lib/ + index.js + .node), APP_NODE_ARGS (node flags for the app only), CONNS (500), DUR (30), RUNS (3), PORT. Prints a markdown table row per run and the median.
set -euo pipefail
cd "$(dirname "$0")/.."
MODE=${1:-shim}; PORT=${PORT:-3919}; RUNS=${RUNS:-3}; DUR=${DUR:-30}; CONNS=${CONNS:-500}
OUT=$(mktemp -d); trap 'kill $(jobs -p) 2>/dev/null || true; rm -rf "$OUT"' EXIT
[ -n "${EXPRESS_RS_DIR:-}" ] || npx napi build --platform --release >/dev/null 2>&1 # EXPRESS_RS_DIR: measure a snapshot, no build

urls() { # rust-only alternates a static hit and a CORS preflight
  if [ "$MODE" = rust-only ]; then echo "http://127.0.0.1:$PORT/app.css"; else echo "http://127.0.0.1:$PORT/users/42?x=1"; fi
}
for run in $(seq "$RUNS"); do
  PORT=$PORT node ${APP_NODE_ARGS:-} bench/gc-app.mjs "$MODE" >"$OUT/app-$run.log" 2>&1 & pid=$!
  until grep -q ready "$OUT/app-$run.log" 2>/dev/null; do sleep 0.1; done
  oha -c 50 -z 3s --no-tui --output-format quiet "$(urls)" >/dev/null
  [ "$MODE" = rust-only ] && oha -c 50 -n 5000 --no-tui --output-format quiet -m OPTIONS "$(urls)" >/dev/null
  kill -USR2 $pid; sleep 0.2
  oha -c "$CONNS" -z "${DUR}s" -w --no-tui --output-format json "$(urls)" >"$OUT/oha-$run.json"
  [ "$MODE" = rust-only ] && oha -c 50 -n 100000 --no-tui --output-format json -m OPTIONS "$(urls)" >"$OUT/pre-$run.json"
  kill -INT $pid; wait $pid 2>/dev/null || true
done

node - "$OUT" "$RUNS" "$MODE" "$CONNS" "$DUR" <<'JS'
const fs = require('fs'), os = require('os'); const [dir, runs, mode, conns, dur] = process.argv.slice(2)
const rows = []
for (let i = 1; i <= runs; i++) {
  const o = JSON.parse(fs.readFileSync(`${dir}/oha-${i}.json`))
  const app = JSON.parse(fs.readFileSync(`${dir}/app-${i}.log`, 'utf8').trim().split('\n').pop())
  let n = Object.values(o.statusCodeDistribution).reduce((a, b) => a + b, 0)
  const bad = n - (o.statusCodeDistribution['200'] || 0) + Object.values(o.errorDistribution || {}).reduce((a, b) => a + b, 0)
  if (mode === 'rust-only') n += Object.values(JSON.parse(fs.readFileSync(`${dir}/pre-${i}.json`)).statusCodeDistribution).reduce((a, b) => a + b, 0)
  const per = 1e5 / n
  rows.push({ rps: o.summary.requestsPerSec, p99: o.latencyPercentiles.p99 * 1000, gc: app.gcCount * per, ms: app.gcMs * per, js: app.jsCalls, rss: app.rssMiB, cpu: app.cpuUs / (app.jsCalls || n), n, bad })
}
const med = (k) => rows.map((r) => r[k]).sort((a, b) => a - b)[rows.length >> 1]
console.log(`${mode}: ${os.cpus()[0].model}, load ${os.loadavg()[0].toFixed(1)}; oha -c ${conns} -z ${dur}s -w, ${runs} runs\n`)
console.log('| Run | Requests | RPS | p99 (ms) | GC events / 100k | GC pause ms / 100k | JS calls | RSS MiB | V8-thread CPU us/req | non-200 + errors |\n|---|---|---|---|---|---|---|---|---|---|')
rows.forEach((r, i) => console.log(`| ${i + 1} | ${r.n} | ${Math.round(r.rps)} | ${r.p99.toFixed(1)} | ${r.gc.toFixed(1)} | ${r.ms.toFixed(1)} | ${r.js} | ${r.rss.toFixed(0)} | ${r.cpu.toFixed(1)} | ${r.bad} |`))
const m = { rps: med('rps'), p99Ms: med('p99'), errors: rows.reduce((a, r) => a + r.bad, 0), gcEventsPer100k: med('gc'), gcPauseMsPer100k: med('ms'), jsCalls: med('js'), rssMiB: med('rss'), v8CpuUsPerReq: med('cpu') }
console.log(`| **median** | | ${Math.round(med('rps'))} | ${med('p99').toFixed(1)} | ${med('gc').toFixed(1)} | ${med('ms').toFixed(1)} | ${med('js')} | ${med('rss').toFixed(0)} | ${med('cpu').toFixed(1)} | |`)
require('./bench/result.js').writeResult(`gc-${mode}`, 'bench/gc.sh', {
  oha: { connections: +conns, durationSec: +dur, runs: +runs, flags: `-c ${conns} -z ${dur}s -w`, aggregate: 'median' },
  workloads: [{ key: mode, name: mode === 'rust-only' ? 'Rust-only (static + CORS preflight)' : 'Shim route GET /users/:id', express: null, expressRs: m }],
})
JS
