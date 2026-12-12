#!/usr/bin/env bash
# RX-01 go/no-go gate: 500 conns x 30 s, 3 runs per server, same machine and flags.
# AC-4: 0 non-2xx, 0 socket errors. AC-5: last-10 s RSS mean within 10% of the 10-20 s mean (last run).
# AC-6: median RPS >= 3x express.
set -euo pipefail
cd "$(dirname "$0")/.."
PORT=${PORT:-3917}; RUNS=${RUNS:-3}; DUR=${DUR:-30}; CONNS=${CONNS:-500}
OUT=$(mktemp -d); trap 'kill $(jobs -p) 2>/dev/null || true; rm -rf "$OUT"' EXIT
URL="http://127.0.0.1:$PORT/users/42?x=1"
FLAGS=(-c "$CONNS" -z "${DUR}s" -w --no-tui --output-format json)

npx napi build --platform --release >/dev/null 2>&1

run_server() { # name script
  local name=$1 script=$2
  PORT=$PORT node "$script" >"$OUT/$name.log" 2>&1 & local pid=$!
  until grep -q ready "$OUT/$name.log" 2>/dev/null; do sleep 0.1; done
  oha -c 50 -z 3s --no-tui --output-format quiet "$URL" >/dev/null # warmup
  for run in $(seq "$RUNS"); do
    (t=0; while kill -0 $pid 2>/dev/null; do echo "$t $(ps -o rss= -p $pid)"; t=$((t+1)); sleep 1; done) >"$OUT/$name-rss-$run.txt" & local sampler=$!
    oha "${FLAGS[@]}" "$URL" >"$OUT/$name-$run.json"
    kill $sampler 2>/dev/null || true
  done
  kill $pid; wait $pid 2>/dev/null || true
}

run_server express bench/express-baseline.mjs
run_server rust bench/rust-poc.mjs

node - "$OUT" "$RUNS" "$CONNS" "$DUR" <<'JS'
const fs = require('fs'); const [dir, runs, conns, dur] = process.argv.slice(2)
const os = require('os')
const stats = (name) => {
  const rs = []; let non2xx = 0, errors = 0
  for (let i = 1; i <= runs; i++) {
    const j = JSON.parse(fs.readFileSync(`${dir}/${name}-${i}.json`))
    rs.push(j.summary.requestsPerSec)
    for (const [code, n] of Object.entries(j.statusCodeDistribution || {})) if (!code.startsWith('2')) non2xx += n
    errors += Object.values(j.errorDistribution || {}).reduce((a, b) => a + b, 0)
  }
  const rss = fs.readFileSync(`${dir}/${name}-rss-${runs}.txt`, 'utf8').trim().split('\n').map((l) => Number(l.split(' ')[1]) / 1024).filter(Boolean)
  const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length
  const mid = mean(rss.slice(10, 20)), last = mean(rss.slice(-10))
  return { median: rs.sort((a, b) => a - b)[Math.floor(rs.length / 2)], rs, non2xx, errors, mid, last, drift: (last - mid) / mid }
}
const e = stats('express'), r = stats('rust'), ratio = r.median / e.median
const row = (n, s) => `| ${n} | ${s.rs.map((x) => Math.round(x)).join(' / ')} | ${Math.round(s.median)} | ${s.non2xx} | ${s.errors} | ${s.mid.toFixed(0)} → ${s.last.toFixed(0)} MB (${(s.drift * 100).toFixed(1)}%) |`
console.log(`CPU: ${os.cpus()[0].model} (${os.cpus().length} threads), load ${os.loadavg()[0].toFixed(1)}; oha -c ${conns} -z ${dur}s, ${runs} runs\n`)
console.log('| Server | RPS per run | Median RPS | non-2xx | socket errors | RSS 10–20 s → last 10 s |\n|---|---|---|---|---|---|')
console.log(row('express@5.3.0', e)); console.log(row('express-rs', r))
const ac4 = r.non2xx === 0 && r.errors === 0, ac5 = Math.abs(r.drift) <= 0.1, ac6 = ratio >= 3
console.log(`\nAC-4 ${ac4 ? 'PASS' : 'FAIL'} | AC-5 ${ac5 ? 'PASS' : 'FAIL'} | AC-6 ${ac6 ? 'PASS' : 'FAIL'} (${ratio.toFixed(2)}x)`)
// The dashboard's bridge tile reads `workloads` from this run; before, the gate printed markdown only.
const side = (s) => ({ rps: s.median, p99Ms: null, errors: s.non2xx + s.errors, runsRps: s.rs.map(Math.round), rssMb: { early: s.mid, late: s.last } })
require('./bench/result.js').writeResult('bridge-gate', 'bench/gate.sh', {
  oha: { connections: +conns, durationSec: +dur, runs: +runs, flags: `-c ${conns} -z ${dur}s`, aggregate: 'median' },
  workloads: [
    { key: 'bridge', name: 'Bare bridge GET /users/:id', express: side(e), expressRs: side(r), vsExpress: ratio, rssDrift: r.drift, pass: ac4 && ac5 && ac6 },
  ],
})
process.exit(ac4 && ac5 && ac6 ? 0 : 1)
JS
