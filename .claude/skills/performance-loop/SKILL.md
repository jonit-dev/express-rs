---
name: performance-loop
description: Build-Measure-Learn performance loop for express-rs. One hypothesis per iteration, release build, bench scripts that write bench/results/*.json, CPU profile, dashboard compare, keep or revert, log in docs/performance-log.md. Use for "performance loop", "build measure learn", "optimize express-rs", "make express-rs faster", "open the dashboard", "a workload is under 1.0x", "profile express-rs".
---

# express-rs performance loop

One iteration = one hypothesis = one small change = one verdict. Generic method: `~/.agents/skills/performance-optimization-loop`.
This skill is the express-rs version. Rules that never bend:

- **Hard gate (João):** express-rs is never slower than `express@5.3.0` on any workload. A workload under 1.0x is a failed iteration.
- **AGENTS.md rule 3, no benchmark cheating:** fresh payload per request, no response caches, same `oha` flags, same machine for both servers.
- **One change per iteration.** Two changes cannot be told apart. Stage files by path: other agents share the repo.
- **Stop after 2 failed iterations with the same cause.** Write the wrong assumption in the log, then re-plan. Do not rerun rejected code hoping for a better draw.
- **Do not run two timing runs at once** (`pgrep -f '^oha'` must print nothing). Do not benchmark while another agent benchmarks.

## 0. Start

1. Read `docs/performance-log.md` whole. Do not retry a lever listed as REVERT unless you can name what changed.
2. Open the dashboard: `npm run dashboard` (http://localhost:5173). Weakest KPI = lowest speedup tile, any red tile, or the highest GC pause.
3. Pick the hypothesis from the dashboard, a red workload, or a CPU profile (step 2). Write it as a structural cause: "X runs N times per request but its result is constant".

## 1. Build

1. Smallest change that tests the hypothesis. Touch no unrelated code.
2. `source ~/.nvm/nvm.sh && nvm use 24 && npm run check` must exit 0 (Biome, rustfmt, clippy, cargo tests, node tests).
3. Compat must not drop: `node scripts/compat-report.mjs` prints 1261/1261 (the baseline of real Express too).
4. **Trap:** `npm run check` leaves a DEBUG binary (`build:debug`). A debug binary measures nothing. Always do step 2.1 before timing.

## 2. Measure

1. **Release build:** `npm run build` (that is `napi build --platform --release`). `bench/gc.sh` and `bench/gate.sh` rebuild release themselves. `bench/workloads.sh` (`npm run bench`) never builds: it benchmarks a snapshot of the release `.node` that is already there. The CPU profile recipe does not: build first.
2. **Quiet machine:** `uptime` and `pgrep -f '^oha'`. This desktop has 24 threads. Load above about 20 distorts RPS: run on the laptop (skill `laptop-offload`) or accept it and note it. The JSON records `load`, and the dashboard flags runs at half the thread count or more as "loaded machine".
3. **Baseline first, same session.** Check out the base commit (or `git stash`), run the suite, then the candidate. A result file from another day or another load is not a baseline.
4. **Bench scripts** (interleaved express/express-rs rounds, median of 3, each writes one file to `bench/results/`):
   - `npm run bench [-- <workload>...]` (`bench/workloads.sh`, RX-13): hello, routes-1000, realistic-stack, static-br, json-post, sse-10k, alpine-install on express, express-rs and fulmine.js, `oha -c 100 -z 10s`. Env: `RUNS`, `DUR`, `CONNS`, `LANE`.
   - `bench/gc.sh shim` and `bench/gc.sh rust-only` : GC events and pause per 100k requests, `oha -c 500 -z 30s`.
   - `bench/gate.sh` : bare-bridge gate and RSS. It prints markdown only (no JSON file yet).
   - Noise floor: run the same build twice. A gain under 3x the difference is not a gain.
5. **CPU profile** (find the next hypothesis, run it on the workload you want to speed up: `static|json|api`):

```sh
P=$(mktemp -d); W=api   # api = CORS + gzip + route
PORT=3931 node --cpu-prof --cpu-prof-dir=$P \
  --import 'data:text/javascript,process.on("SIGINT",()=>process.exit(0))' \
  bench/workloads-app.mjs $W >$P/log 2>&1 & pid=$!
until grep -q ready $P/log; do sleep 0.1; done
oha -c 100 -z 10s --no-tui --output-format quiet -H accept-encoding:gzip -H origin:https://app.example http://127.0.0.1:3931/api/items/7
kill -INT $pid; wait $pid
node bench/profile-top.mjs $P/*.cpuprofile 25   # top self-time, idle excluded
```

   The SIGINT preload is required: without `process.exit` the profile is never written. For `json` use `-m POST -T application/json -d '{"a":1}' .../echo`, for `static` use `/app.css`. Profile load is not a benchmark: never record its RPS. For Rust time use `perf record -g` on the same process.

## 3. Learn

1. `npm run dashboard`. The new run shows in "Speedup history" and the per-workload bars. Select the previous run in "Workload run" to compare the same suite.
2. **Keep only if all hold:**
   - RPS gain beyond the noise floor (at least 3x it, and at least 3%) on the targeted workload.
   - No workload under 1.0x versus Express, in the dashboard hero tile.
   - p99 is no worse on any workload. Errors stay 0. GC pause does not rise.
   - `npm run check` is green and compat is still 1261/1261.
3. **Keep:** commit the code and the kept `bench/results/*.json` together. Message: hypothesis, before and after RPS and p99, load. Delete result files of discarded runs.
4. **Revert:** `git checkout -- <files>` (or `git revert`). Keep the failed run's numbers in the log, not in `bench/results/`.
5. **Log every iteration** (keep or revert) by appending to `docs/performance-log.md`:

```markdown
### YYYY-MM-DD: <hypothesis in one line>: KEEP | REVERT
- Change: <files, one line>
- Before -> after: <workload RPS and p99, median of 3>, load <n>/24, commit <sha>
- Cause: <why it paid or did not>
- Next: <next hypothesis>
```

## Quick checks

- Dashboard shows a red tile or hero under 1.00x: stop, the iteration failed. Revert or fix before anything else.
- All runs show "loaded machine": numbers are indicative. Say so in the log.
- Result JSON schema and dashboard data rules: `dashboard/README.md`.
