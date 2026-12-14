#!/usr/bin/env bash
# RX-13 positioning suite: express@5.3.0 vs express-rs vs fulmine.js vs Go net/http, one markdown table + bench/results/*.json.
# Usage: bench/workloads.sh [workload ...]   (default: all)
#   workloads: hello routes-1000 hello-pure routes-pure validate-shape realistic-stack static-br json-post api dynamic-gzip dynamic-br sse-10k alpine-install equal-core
#   (static-br runs a br and a gzip row; dynamic-gzip / dynamic-br compress a fresh ~22 KB body per request, no cache; json-post runs @1c, @4c and the equal-core row; hello adds equal-core-hello)
#   stack-opt-in includes stock, cookies only, logging only and both adapters, plus stock and combined worker rows.
#   stack-snapshot adds deep-frozen (Object.freeze) item data to both adapters, in ordinary and worker rows.
#   (equal-core alone runs the worker rows for json-post, hello and realistic-stack)
#   Equal-core rows (RX-28): fulmine `cluster: N` and express-rs `{ workers: N }` on the same N cores. Every other row
#   runs every target as one process (no cluster, no workers).
# Env: CONNS (100), DUR (10), RUNS (3), PORT, CORES (4, the json-post@Nc and equal-core size),
#      N and HOLD (sse-10k: 10000 streams, 60 s), SERVER_CPUS / OHA_CPUS (taskset lists for pinned rows),#      LANE (auto by default — uses lib/lane.js pickLane; LANE=uv or LANE=tokio forces a lane),
#      RECORD (1 by default; 0 prints the table without writing bench/results/*.json).
# The suite benchmarks a snapshot of lib/ + the release .node copied to a temp dir before it starts, so a
# rebuild in the working tree cannot change the numbers. Run `npm run build` first; this script never builds.
set -euo pipefail
cd "$(dirname "$0")/.."
PORT=${PORT:-3918}; RUNS=${RUNS:-3}; DUR=${DUR:-10}; CONNS=${CONNS:-100}; CORES=${CORES:-4}
LANE=${LANE:-auto}; RECORD=${RECORD:-1}; export LANE RECORD
OUT=$(mktemp -d); PID=""
up() { (exec 3<>/dev/tcp/127.0.0.1/"$PORT") 2>/dev/null; }
# stop: kill the whole process group, then wait until it is gone and the port is closed, so the next target can bind.
stop() {
  [ -n "$PID" ] || return 0
  kill -- -"$PID" 2>/dev/null || true
  while kill -0 -- -"$PID" 2>/dev/null; do sleep 0.05; done
  while up; do sleep 0.05; done
  PID=""
}
trap 'stop; rm -rf "$OUT"' EXIT
# cpu_ticks: utime + stime of every process in the server's session, in clock ticks (RX-25 AC-4 CPU per request).
cpu_ticks() {
  local t=0 p f
  for p in $(ps --sid "$PID" -o pid=); do
    read -r -a f <"/proc/$p/stat" 2>/dev/null || continue
    t=$((t + f[13] + f[14]))
  done
  echo "$t"
}
export CLK_TCK=$(getconf CLK_TCK)
BASE="http://127.0.0.1:$PORT"
BODY='{"user":{"id":42,"name":"Ada","roles":["admin","dev"]},"items":[1,2,3,4,5,6,7,8]}'
TARGETS=(express express-rs fulmine go)
WANT=("$@"); [ ${#WANT[@]} -gt 0 ] || WANT=(hello routes-1000 hello-pure routes-pure validate-shape realistic-stack static-br json-post api dynamic-gzip dynamic-br sse-10k alpine-install)
want() { [[ " ${WANT[*]} " == *" $1 "* ]]; }

# Snapshot: release binary + lib/ + loader, node_modules linked. A debug build (~49 MB) is refused.
SNAP=$OUT/snap; mkdir -p "$SNAP"
cp -r lib index.js package.json "$SNAP"/; ln -s "$PWD/node_modules" "$SNAP/node_modules"
ls ./*.node >/dev/null 2>&1 || { echo "no express-rs .node here: run npm run build first" >&2; exit 1; }
cp ./*.node "$SNAP"/
if [ -n "$(find "$SNAP" -maxdepth 1 -name '*.node' -size +20M)" ]; then echo "the .node is a debug build, rebuild with npm run build" >&2; exit 1; fi
export EXPRESS_RS_DIR=$SNAP

# Compile Go baseline once before timing starts. A measurement host without the Go toolchain uses the prebuilt
# binary beside the sources (built from them with the version in go.mod); pass GO_BIN to force one.
if [ -n "${GO_BIN:-}" ] || command -v go >/dev/null; then
  (cd bench/go-workloads && ${GO_BIN:-go} build -o "$OUT/go-workloads" .)
else
  cp bench/go-workloads/go-workloads "$OUT/go-workloads"
fi

# Pinned rows: the server gets the first thread of the first N cores, oha gets the next cores.
CORE_CPUS=($(lscpu -p=CPU,CORE | grep -v '^#' | awk -F, '!seen[$2]++ {print $1}'))
cpus() { local IFS=,; echo "${CORE_CPUS[*]:$1:$2}"; } # cpus <first> <count>
OHA_CPUS=${OHA_CPUS:-$(cpus "$CORES" 4)}

# row <key> <app workload> <server cpus|-> <cluster|-> <targets...> -- <oha args...>
row() {
  local key=$1 app=$2 cpus=$3 cluster=$4; shift 4
  local adapters=""
  case "$key" in
    stack-opt-in|equal-core-stack-opt-in) adapters=both ;;
    stack-opt-in-cookies) adapters=cookies ;;
    stack-opt-in-logging) adapters=logging ;;
    stack-snapshot|equal-core-stack-snapshot) adapters=snapshot ;;
  esac
  local targets=(); while [ "$1" != -- ]; do targets+=("$1"); shift; done; shift
  local pre=() opre=() gmp=""
  if [ "$cpus" != - ]; then
    pre=(taskset -c "$cpus")
    opre=(taskset -c "$OHA_CPUS")
    gmp=$(( $(tr -cd ',' <<<"$cpus" | wc -c) + 1 ))
  fi
  echo "$key" >>"$OUT/rows.txt"
  for run in $(seq "$RUNS"); do
    for t in "${targets[@]}"; do # interleaved, so machine load drift hits every target alike
      local cl="" wk=""
      if [ "$cluster" != - ]; then if [ "$t" = fulmine ]; then cl=$cluster; elif [ "$t" = express-rs ]; then wk=$cluster; fi; fi
      if [ "$t" = go ]; then
        if [ -n "$gmp" ]; then
          PORT=$PORT GOMAXPROCS=$gmp setsid "${pre[@]}" "$OUT/go-workloads" "$app" >"$OUT/log" 2>&1 & PID=$!
        else
          PORT=$PORT setsid "${pre[@]}" "$OUT/go-workloads" "$app" >"$OUT/log" 2>&1 & PID=$!
        fi
      else
        STACK_ADAPTERS=$adapters TARGET=$t PORT=$PORT CLUSTER=$cl WORKERS=$wk \
          setsid "${pre[@]}" node bench/workloads-app.mjs "$app" >"$OUT/log" 2>&1 & PID=$!
      fi
      until up; do
        kill -0 "$PID" 2>/dev/null || { cat "$OUT/log" >&2; exit 1; }; sleep 0.1
      done
      sleep 0.5 # cluster workers finish binding
      "${opre[@]}" oha -c 50 -z 2s --no-tui --output-format quiet "$@" >/dev/null
      local before; before=$(cpu_ticks)
      "${opre[@]}" oha -c "$CONNS" -z "${DUR}s" -w --no-tui --output-format json "$@" >"$OUT/$key-$t-$run.json"
      echo $(($(cpu_ticks) - before)) >"$OUT/$key-$t-$run.cpu"
      kill -0 "$PID" 2>/dev/null || { echo "$key: $t died during run $run; server log:" >&2; cat "$OUT/log" >&2; exit 1; }
      ps --sid "$PID" -o rss= | awk '{s+=$1} END {print s*1024}' >"$OUT/$key-$t-$run.rss"
      stop
    done
  done
}

POST=(-m POST -T application/json -d "$BODY" -H origin:https://app.example "$BASE/orders")
if want hello; then
  row hello hello - - "${TARGETS[@]}" -- "$BASE/users/42?q=x"
fi
if want hello || want equal-core; then
  row equal-core-hello hello "$(cpus 0 "$CORES")" "$CORES" fulmine express-rs go -- "$BASE/users/42?q=x"
fi
want routes-1000 && row routes-1000 routes-1000 - - "${TARGETS[@]}" -- "$BASE/r987/42"
# Closure-free twins of hello / routes-1000 (Math.random() per request): route lowering can apply on express-rs.
want hello-pure && row hello-pure hello-pure - - "${TARGETS[@]}" -- "$BASE/users/42?q=x"
want routes-pure && row routes-pure routes-pure - - "${TARGETS[@]}" -- "$BASE/r987/42"
# RX-25 AC-4: closure-free POST (auth header + two JSON fields) that route lowering can answer without V8.
VALIDATE=(-m POST -T application/json -d '{"name":"widget","qty":3}' -H 'authorization: Bearer bench' "$BASE/validate")
want validate-shape && row validate-shape validate-shape - - "${TARGETS[@]}" -- "${VALIDATE[@]}"
if want validate-shape || want equal-core; then
  row equal-core-validate validate-shape "$(cpus 0 "$CORES")" "$CORES" fulmine express-rs go -- "${VALIDATE[@]}"
fi
STACK=(-H cookie:sid=abc -H origin:https://app.example "$BASE/api/items/7")
if want realistic-stack || want stack-opt-in; then
  row realistic-stack realistic-stack - - "${TARGETS[@]}" -- "${STACK[@]}"
fi
if want realistic-stack || want equal-core || want stack-opt-in; then
  row equal-core-realistic-stack realistic-stack "$(cpus 0 "$CORES")" "$CORES" fulmine express-rs go -- "${STACK[@]}"
fi
if want stack-opt-in; then
  for key in stack-opt-in-cookies stack-opt-in-logging stack-opt-in; do
    row "$key" realistic-stack - - "${TARGETS[@]}" -- "${STACK[@]}"
  done
  row equal-core-stack-opt-in realistic-stack "$(cpus 0 "$CORES")" "$CORES" fulmine express-rs go -- "${STACK[@]}"
fi
if want stack-snapshot; then
  row stack-snapshot realistic-stack - - "${TARGETS[@]}" -- "${STACK[@]}"
  row equal-core-stack-snapshot realistic-stack "$(cpus 0 "$CORES")" "$CORES" fulmine express-rs go -- "${STACK[@]}"
fi
if want static-br; then
  row static-br static-br - - "${TARGETS[@]}" -- -H accept-encoding:br "$BASE/app.css"
  row static-gzip static-br - - "${TARGETS[@]}" -- -H accept-encoding:gzip "$BASE/app.css"
fi
if want json-post; then
  row json-post@1c json-post "$(cpus 0 1)" - "${TARGETS[@]}" -- "${POST[@]}"
  row json-post@${CORES}c json-post "$(cpus 0 "$CORES")" - "${TARGETS[@]}" -- "${POST[@]}"
fi
if want json-post || want equal-core; then
  row equal-core json-post "$(cpus 0 "$CORES")" "$CORES" fulmine express-rs go -- "${POST[@]}"
fi
# CORS + compression + JSON (RX-23 AC-3): a gzip client reads a 40-item JSON body.
want api && row api api - - "${TARGETS[@]}" -- -H origin:https://app.example -H accept-encoding:gzip "$BASE/api/items/7"
# Fresh ~22 KB JSON per request through compression() on every target: the uncached counterpart of the static rows.
want dynamic-gzip && row dynamic-gzip dynamic-gzip - - "${TARGETS[@]}" -- -H accept-encoding:gzip "$BASE/dyn/7"
want dynamic-br && row dynamic-br dynamic-br - - "${TARGETS[@]}" -- -H accept-encoding:br "$BASE/dyn/7"
if want sse-10k; then
  RESULT_JSON=$OUT/sse.json node bench/sse-hold.mjs "${TARGETS[@]}" >"$OUT/sse.log"
fi

node - "$OUT" "$RUNS" "$CONNS" "$DUR" "$CORES" "$SNAP" <<'JS'
const fs = require('node:fs')
const os = require('node:os')
const [dir, runs, conns, dur, cores, snap] = process.argv.slice(2)
const MiB = 1024 * 1024
const med = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]
const keys = { express: 'express', 'express-rs': 'expressRs', fulmine: 'fulmine', go: 'go' }

function stat(row, target) {
  const js = Array.from({ length: +runs }, (_, i) => {
    try {
      return JSON.parse(fs.readFileSync(`${dir}/${row}-${target}-${i + 1}.json`))
    } catch {
      return null
    }
  }).filter(Boolean)
  if (!js.length) return null
  const rss = Array.from({ length: js.length }, (_, i) => +fs.readFileSync(`${dir}/${row}-${target}-${i + 1}.rss`, 'utf8'))
  const nonOk = (j) => Object.entries(j.statusCodeDistribution || {}).filter(([c]) => !c.startsWith('2')).reduce((a, [, v]) => a + v, 0)
  const errors = js.reduce((n, j) => n + nonOk(j) + Object.values(j.errorDistribution || {}).reduce((a, b) => a + b, 0), 0)
  // Server CPU (all processes of its session) over the timed run, per answered request.
  const cpu = js.map((j, i) => {
    const file = `${dir}/${row}-${target}-${i + 1}.cpu`
    const requests = Object.values(j.statusCodeDistribution || {}).reduce((a, b) => a + b, 0)
    return fs.existsSync(file) && requests ? ((+fs.readFileSync(file, 'utf8') / +process.env.CLK_TCK) * 1e6) / requests : null
  })
  const cpuUsPerReq = cpu.includes(null) ? null : med(cpu)
  return { rps: med(js.map((j) => j.summary.requestsPerSec)), p99Ms: med(js.map((j) => j.latencyPercentiles.p99 * 1000)), rssMb: med(rss) / MiB, errors, cpuUsPerReq }
}

// Owner minimum 2026-12-11: 2x raw Fulmine RPS, including workers. Keep independent efficiency and Express gates.
const minRps = 2
const expressGoals = {
  'static-br': { e: 15 },
  'static-gzip': { e: 15 },
  'dynamic-gzip': { e: 1 },
  'dynamic-br': { e: 1 },
  'json-post@1c': { e: 5, p99e: 0.5 },
  [`json-post@${cores}c`]: { e: 5, p99e: 0.5 },
}
const x = (n) => (n == null ? '-' : `${n.toFixed(2)}x`)
const num = (v, f) => (v == null ? '-' : f(v))
const quad = (r, f) => ['express', 'express-rs', 'fulmine', 'go'].map((t) => num(r[t], f)).join(' / ')
const rows = fs.existsSync(`${dir}/rows.txt`) ? fs.readFileSync(`${dir}/rows.txt`, 'utf8').trim().split('\n').filter(Boolean) : []
// Equal-core rows (RX-28): fulmine cluster=N vs express-rs workers=N vs Go (GOMAXPROCS=N), RPS per GiB of summed RSS.
function equalCoreRow(key, r) {
  const perGib = (s) => (s ? s.rps / (s.rssMb / 1024) : null)
  const record = {
    cores: +cores,
    workers: +cores, // express-rs { workers } of this row; every other row runs express-rs as one process
    fulmineCluster: r.fulmine,
    expressRs: r['express-rs'],
    ...(r.go && { go: r.go, goRpsPerGib: perGib(r.go) }),
    fulmineRpsPerGib: perGib(r.fulmine),
    expressRsRpsPerGib: perGib(r['express-rs']),
  }
  const ratio = record.expressRsRpsPerGib / record.fulmineRpsPerGib
  const goRatio = record.goRpsPerGib ? record.expressRsRpsPerGib / record.goRpsPerGib : null
  const rawRatio = record.expressRs.rps / record.fulmineCluster.rps
  record.pass = rawRatio >= minRps && ratio >= 1 && r['express-rs'].errors === 0 && r.fulmine.errors === 0 && (r.go?.errors ?? 0) === 0
  const [rs, fu, go] = [r['express-rs'], r.fulmine, r.go]
  const name = key === 'equal-core' ? 'equal-core json-post' : key.replace('equal-core-', 'equal-core ')
  const line = `| ${name} (${cores}c, express-rs workers=${cores} vs fulmine cluster=${cores}; vs fulmine = RPS per GiB RSS) | - / ${Math.round(rs.rps)} / ${Math.round(fu.rps)} / ${num(go, (s) => Math.round(s.rps))} | - / ${rs.p99Ms.toFixed(1)} / ${fu.p99Ms.toFixed(1)} / ${num(go, (s) => s.p99Ms.toFixed(1))} | - / ${rs.rssMb.toFixed(0)} / ${fu.rssMb.toFixed(0)} / ${num(go, (s) => s.rssMb.toFixed(0))} | - | ${x(ratio)} (${Math.round(record.expressRsRpsPerGib)} vs ${Math.round(record.fulmineRpsPerGib)}) | ${x(goRatio)}${record.goRpsPerGib ? ` (${Math.round(record.expressRsRpsPerGib)} vs ${Math.round(record.goRpsPerGib)})` : ''} | RPS ${x(rawRatio)} >=${minRps}x, RPS/GiB >=1.00x vs fulmine | ${record.pass ? 'pass' : 'FAIL'} |`
  return { line, record }
}
const table = []
const results = []
const workerRows = {}
const workerKeys = {
  'equal-core': 'equalCore',
  'equal-core-hello': 'equalCoreHello',
  'equal-core-validate': 'equalCoreValidate',
  'equal-core-realistic-stack': 'equalCoreStack',
  'equal-core-stack-opt-in': 'equalCoreAdapters',
  'equal-core-stack-snapshot': 'equalCoreSnapshot',
}

for (const key of rows) {
  const r = Object.fromEntries(Object.keys(keys).map((t) => [t, stat(key, t)]))
  if (workerKeys[key]) {
    const eq = equalCoreRow(key, r)
    table.push(eq.line)
    workerRows[workerKeys[key]] = eq.record
    continue
  }
  const g = expressGoals[key] ?? {}
  const ve = r.express ? r['express-rs'].rps / r.express.rps : null
  const vf = r.fulmine ? r['express-rs'].rps / r.fulmine.rps : null
  const vg = r.go ? r['express-rs'].rps / r.go.rps : null
  const p99e = r.express ? r['express-rs'].p99Ms / r.express.p99Ms : null
  const errs = Object.values(r).reduce((n, s) => n + (s?.errors ?? 0), 0)
  const pass = errs === 0 && (g.e == null || (ve != null && ve >= g.e)) && (vf != null && vf >= minRps) && (g.p99e == null || (p99e != null && p99e <= g.p99e))
  const goal = [g.e && `vs express >=${g.e}x`, `vs fulmine >=${minRps.toFixed(2)}x`, g.p99e && `p99 <=${g.p99e}x express`].filter(Boolean).join(', ')
  table.push(`| ${key} | ${quad(r, (s) => Math.round(s.rps))} | ${quad(r, (s) => s.p99Ms.toFixed(1))} | ${quad(r, (s) => s.rssMb.toFixed(0))} | ${x(ve)} | ${x(vf)} | ${x(vg)} | ${goal} | ${pass ? 'pass' : 'FAIL'}${errs ? ` (${errs} errors)` : ''} |`)
  const out = (s) => (s ? { rps: s.rps, p99Ms: s.p99Ms, rssMb: s.rssMb, errors: s.errors, cpuUsPerReq: s.cpuUsPerReq } : null)
  results.push({ key, name: key, express: out(r.express), expressRs: out(r['express-rs']), fulmine: out(r.fulmine), go: out(r.go), vsExpress: ve, vsFulmine: vf, vsGo: vg, pass })
}

let sse = null
if (fs.existsSync(`${dir}/sse.json`)) {
  const s = Object.fromEntries(JSON.parse(fs.readFileSync(`${dir}/sse.json`, 'utf8')).map((o) => [o.target, o]))
  const ve = s['express-rs'].heldRssMb / s.express.heldRssMb
  const vf = s['express-rs'].heldRssMb / s.fulmine.heldRssMb
  const vg = s.go ? s['express-rs'].heldRssMb / s.go.heldRssMb : null
  const all = Object.values(s)
  const pass = ve <= 0.4 && vf <= 1 && all.every((o) => o.alive === o.afterRamp)
  sse = { streams: s['express-rs'].afterRamp, rows: s, vsExpress: ve, vsFulmine: vf, ...(vg != null && { vsGo: vg }), pass }
  const held = (t) => (s[t] ? s[t].heldRssMb.toFixed(0) : '-')
  table.push(`| sse-10k (${sse.streams} streams, held; ratios are RSS, lower is better) | - | - | ${held('express')} / ${held('express-rs')} / ${held('fulmine')} / ${held('go')} | ${x(ve)} | ${x(vf)} | ${x(vg)} | RSS <=0.40x express, <=1.00x fulmine | ${pass ? 'pass' : 'FAIL'} |`)
}

if (table.length) {
  console.log(`\nTargets in each cell: express / express-rs / fulmine / go.  Lane: ${process.env.LANE}.\n`)
  console.log('| Row | RPS | p99 (ms) | RSS (MiB) | express-rs vs express | express-rs vs fulmine | express-rs vs go | Goal | Result |\n|---|---|---|---|---|---|---|---|---|')
  console.log(table.join('\n'))
  console.log('\nServer CPU µs/req (express / express-rs / fulmine / go):')
  for (const key of rows) {
    const r = Object.fromEntries(Object.keys(keys).map((t) => [t, stat(key, t)]))
    console.log(`- ${key}: ${quad(r, (s) => (s.cpuUsPerReq == null ? '-' : s.cpuUsPerReq.toFixed(1)))}`)
  }
  console.log(`\nCPU: ${os.cpus()[0].model} (${os.cpus().length} threads), load ${os.loadavg()[0].toFixed(1)}, Node ${process.version}. oha -c ${conns} -z ${dur}s -w (warm-up -c 50 -z 2s), median of ${runs} runs, interleaved targets; RSS summed over the server's process group after the timed run; snapshot ${snap}.`)
  console.log(`Pinned rows (json-post, equal-core): express-rs runs { workers: N } only in the equal-core rows; server on the first threads of the first N cores via taskset, oha on other cores. Pass/fail is a report, not a build gate.`)
  if (process.env.RECORD !== '0') {
    require('./bench/result.js').writeResult('workloads', 'bench/workloads.sh', {
      oha: { connections: +conns, durationSec: +dur, runs: +runs, flags: `-c ${conns} -z ${dur}s -w`, aggregate: 'median' },
      lane: process.env.LANE,
      workloads: results,
      ...workerRows,
      ...(sse && { sse }),
    })
  }
}
JS

want alpine-install && bench/alpine-install.sh
true
