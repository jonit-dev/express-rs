#!/usr/bin/env bash
# RX-12 AC-5: TLS HTTP/1.1 (vs express https.createServer) and HTTP/2 (vs express http2.createSecureServer).
# Usage: bench/tls.sh [tls-h1|tls-h2 ...]   (default: both)
# Env: PORT (3928), RUNS (3), DUR (10), CONNS (100), RECORD (1).
# Run `npm run build` first; snapshots lib/ + the release .node into a temp dir.
set -euo pipefail
cd "$(dirname "$0")/.."
PORT=${PORT:-3928}; RUNS=${RUNS:-3}; DUR=${DUR:-10}; CONNS=${CONNS:-100}; RECORD=${RECORD:-1}
export RECORD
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

SNAP=$OUT/snap; mkdir -p "$SNAP"
cp -r lib index.js package.json "$SNAP"/; ln -s "$PWD/node_modules" "$SNAP/node_modules"
ls ./*.node >/dev/null 2>&1 || { echo "no express-rs .node here: run npm run build first" >&2; exit 1; }
cp ./*.node "$SNAP"/
if [ -n "$(find "$SNAP" -maxdepth 1 -name '*.node' -size +20M)" ]; then
  echo "the .node is a debug build, rebuild with npm run build" >&2; exit 1
fi
export EXPRESS_RS_DIR=$SNAP

TLS_KEY=$OUT/key.pem; TLS_CERT=$OUT/cert.pem
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 \
  -keyout "$TLS_KEY" -out "$TLS_CERT" -days 1 -nodes -subj /CN=localhost \
  -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" >/dev/null 2>&1
export TLS_KEY TLS_CERT

URL="https://127.0.0.1:$PORT/users/42?q=x"
TARGETS=(express express-rs)
WANT=("$@"); [ ${#WANT[@]} -gt 0 ] || WANT=(tls-h1 tls-h2)
want() { [[ " ${WANT[*]} " == *" $1 "* ]]; }

row() {
  local key=$1 proto=$2; shift 2
  echo "$key" >>"$OUT/rows.txt"
  for run in $(seq "$RUNS"); do
    for t in "${TARGETS[@]}"; do
      TARGET=$t PROTO=$proto PORT=$PORT setsid node bench/tls-app.mjs >"$OUT/log" 2>&1 & PID=$!
      until up; do
        kill -0 "$PID" 2>/dev/null || { cat "$OUT/log" >&2; exit 1; }; sleep 0.1
      done
      oha -c 50 -z 2s --insecure "$@" --no-tui --output-format quiet "$URL" >/dev/null
      oha -c "$CONNS" -z "${DUR}s" -w --insecure "$@" --no-tui --output-format json "$URL" >"$OUT/$key-$t-$run.json"
      kill -0 "$PID" 2>/dev/null || { echo "$key: $t died during run $run" >&2; cat "$OUT/log" >&2; exit 1; }
      ps --sid "$PID" -o rss= | awk '{s+=$1} END {print s*1024}' >"$OUT/$key-$t-$run.rss"
      stop
    done
  done
}

want tls-h1 && row tls-h1 h1
want tls-h2 && row tls-h2 h2 --http2

node - "$OUT" "$RUNS" "$CONNS" "$DUR" "$SNAP" <<'JS'
const fs = require('node:fs')
const os = require('node:os')
const [dir, runs, conns, dur, snap] = process.argv.slice(2)
const MiB = 1024 * 1024
const med = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]

function stat(row, target) {
  const js = Array.from({ length: +runs }, (_, i) => {
    try { return JSON.parse(fs.readFileSync(`${dir}/${row}-${target}-${i + 1}.json`)) } catch { return null }
  }).filter(Boolean)
  if (!js.length) return null
  const rss = Array.from({ length: js.length }, (_, i) => +fs.readFileSync(`${dir}/${row}-${target}-${i + 1}.rss`, 'utf8'))
  const nonOk = (j) => Object.entries(j.statusCodeDistribution || {}).filter(([c]) => !c.startsWith('2')).reduce((a, [, v]) => a + v, 0)
  const errors = js.reduce((n, j) => n + nonOk(j) + Object.values(j.errorDistribution || {}).reduce((a, b) => a + b, 0), 0)
  return { rps: med(js.map((j) => j.summary.requestsPerSec)), p99Ms: med(js.map((j) => j.latencyPercentiles.p99 * 1000)), rssMb: med(rss) / MiB, errors }
}

const rows = fs.existsSync(`${dir}/rows.txt`) ? fs.readFileSync(`${dir}/rows.txt`, 'utf8').trim().split('\n').filter(Boolean) : []
const table = []
const results = []
for (const key of rows) {
  const e = stat(key, 'express')
  const r = stat(key, 'express-rs')
  const ratio = r.rps / e.rps
  const errs = e.errors + r.errors
  table.push(`| ${key} | ${Math.round(e.rps)} / ${Math.round(r.rps)} | ${e.p99Ms.toFixed(1)} / ${r.p99Ms.toFixed(1)} | ${e.rssMb.toFixed(0)} / ${r.rssMb.toFixed(0)} | ${ratio.toFixed(2)}x | ${errs ? `${errs} errors` : 'ok'} |`)
  results.push({ key, express: e, expressRs: r, vsExpress: ratio, pass: errs === 0 })
}
if (table.length) {
  console.log('\nTargets in each cell: express / express-rs.\n')
  console.log('| Row | RPS | p99 (ms) | RSS (MiB) | express-rs vs express | Status |\n|---|---|---|---|---|---|')
  console.log(table.join('\n'))
  console.log(`\nCPU: ${os.cpus()[0].model} (${os.cpus().length} threads), load ${os.loadavg()[0].toFixed(1)}, Node ${process.version}. oha --insecure [-http2] -c ${conns} -z ${dur}s -w (warm-up -c 50 -z 2s), median of ${runs} runs; snapshot ${snap}.`)
  if (process.env.RECORD !== '0') {
    require('./bench/result.js').writeResult('tls', 'bench/tls.sh', {
      oha: { connections: +conns, durationSec: +dur, runs: +runs, flags: `--insecure [--http2] -c ${conns} -z ${dur}s -w`, aggregate: 'median' },
      workloads: results,
    })
  }
}
JS
