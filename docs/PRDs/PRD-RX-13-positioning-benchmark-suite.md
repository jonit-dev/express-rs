# PRD-RX-13 — Positioning Benchmark Suite

**Status:** DONE (official run 2026-12-09 at `bed6917`)
**Priority:** P1 — no launch claim in [functional-requirements.md](../functional-requirements.md) has proof until AC-1..AC-5 measure the four positioning workloads.
**Complexity:** 3 (LOW) — 1–5 files (+1), external packages under test (`fulmine.js`, Docker images) (+1), new bench workloads judged as a new module (+1); risk override: none.
**Owner:** Agent
**Depends on:** PRD-RX-08 (SSE), PRD-RX-03 (native static, CORS, compression). The Alpine workload needs a musl binary: build it locally with `-x` (zig), or take it from the RX-05 matrix.

## Context

[functional-requirements.md](../functional-requirements.md) sets four acceptance benchmarks against `express@5.3.0` and `fulmine.js` 5.34.4 (npm, uWebSockets.js core). Existing tools measure only part of it:

- `bench/workloads.sh` (RX-03): `static`, `json`, `api` (CORS + gzip) against `express` only. It reports RPS, not p99. No Brotli, no validation, no `fulmine.js`.
- `bench/sse-hold.mjs` (RX-08 AC-6): 10k idle SSE streams with RSS for both servers. Not in a suite.
- RX-05 plans `npm run bench` in `benchmarks/run.mjs` with `ultimate-express`. It does not exist yet.

## Solution

Extend `bench/workloads.sh` and `bench/workloads-app.mjs`. Do not write a second harness.

- **Targets:** `express`, `express-rs`, `fulmine` (same app file, the import picks the package). Pin `fulmine.js` exactly in `devDependencies`.
- **Workloads:** `hello` (`GET /users/:id?q=x` → `res.json`), `routes-1000` (1,000 routes, a param in each, request to a late one), `realistic-stack` (`helmet`, `cors`, `cookie-parser`, `express.json()`, `morgan`, as in fulmine's own table), `static-br` (static file with `accept-encoding: br` and `gzip` runs), `json-post` (POST + hand-written schema check + `cors()`), `sse-10k` (wraps `bench/sse-hold.mjs`, adds the `fulmine` target), `alpine-install` (`docker run node:22-alpine`, timed `npm i` of the packed tarballs, offline cache warm, no Rust toolchain).
- **Cores:** `json-post` runs pinned to 1 core and to 4 cores (`taskset`), for the "competitive on 1, win on 4+" claim. An **equal-core** row runs `fulmine.js` with `cluster: 'auto'` against one express-rs process on the same cores and reports RPS per GiB of RSS.
- **Binary isolation:** the suite copies the release `.node` and `lib/` to a temp snapshot before it starts. Reason: on 2026-12-09 another agent rebuilt a debug binary in the shared tree during a run, and express-rs measured about 3x too slow.
- **Output:** one Markdown table plus `bench/results/*.json` (the existing dashboard format). Columns: RPS, p99, RSS, ratio vs `express`, ratio vs `fulmine`, target, pass/fail. CPU model and `oha` flags print under the table (AGENTS.md rule 3).
- `npm run bench` runs the suite. RX-05 AC-3 consumes it, and the RX-05 plan for `benchmarks/run.mjs` is dropped (see Decisions).

The suite reports a miss. It does not fail the build on a miss: RX-14, RX-15 and RX-16 own closing the gaps.

## Non-Goals

- Closing any performance gap (RX-14, RX-15, RX-16).
- `ultimate-express` as a third competitor. The FR doc names `fulmine.js`. Add it only if a launch reviewer asks.

## Acceptance Criteria

- [x] AC-1 [local]: `npm run bench` runs all four workloads on `express`, `express-rs` and `fulmine` and prints one table with RPS, p99, RSS and both ratios. proof: `npm run bench` — Evidence: 2026-12-09, `DUR=2 RUNS=1 N=300 HOLD=2 bench/workloads.sh` and `npm run bench -- hello`: one table, 9 rows (hello, routes-1000, realistic-stack, static-br, static-gzip, json-post@1c, json-post@4c, equal-core, sse-10k) x express / express-rs / fulmine with RPS, p99, RSS, both ratios, goal and result; then `alpine-install` ran from the same command. Smoke, not official numbers: `DUR=2 RUNS=1 N=300 HOLD=2`, Ryzen 9 5900X, load 7 to 9. Example row: hello 23,376 / 30,224 / 76,399 rps (1.29x express, 0.40x fulmine). Official numbers are the orchestrator's run (see Decisions). Reviewer re-check after the `stop` fix: 2026-12-09, `DUR=2 RUNS=1 npm run bench -- hello json-post` five times in a row, exit 0 each time, full table each time (smoke, not official).
- [x] AC-2 [local]: Every route parses its input and serializes a fresh body per request on all three targets. `json-post` rejects an invalid body with 400 on all three. proof: `node --test test/bench/routes.test.mjs` — Evidence: 2026-12-09, `node --test test/bench/routes.test.mjs`: 18 tests, 18 pass, 0 fail (6 per target: hello, routes-1000, realistic-stack, static-br with br and gzip, json-post with five invalid bodies -> 400).
- [x] AC-3 [local]: `json-post` reports results for 1 core and 4 cores, and the equal-core row reports RPS per GiB of RSS for both servers. proof: `npm run bench` table rows `json-post@1c`, `json-post@4c`, `equal-core` — Evidence: 2026-12-09, same smoke run: `json-post@1c` 11,939 / 13,159 / 53,763 rps, `json-post@4c` 14,006 / 30,022 / 54,482 rps (express / express-rs / fulmine), `equal-core` (4c) fulmine `cluster: 4` 193,101 rps vs express-rs 23,712 rps = 494,079 vs 180,047 rps per GiB RSS. Smoke, not official numbers: `DUR=2 RUNS=1 N=300 HOLD=2`, Ryzen 9 5900X, load 7 to 9. After the `stop` fix: `DUR=2 RUNS=1 npm run bench -- hello json-post` 5 of 5 exit 0, last run json-post@1c 15,985 / 23,063 / 58,341 rps, json-post@4c 15,466 / 29,439 / 43,822 rps, equal-core express-rs 32,220 rps vs fulmine cluster=4 130,785 rps (smoke, not official).
- [x] AC-4 [local]: `alpine-install` records the `npm i` wall time and a served request in `node:22-alpine` for `express-rs`, and the install result for `fulmine.js`. proof: `npm run bench -- alpine-install` — Evidence: 2026-12-09, `bench/alpine-install.sh` (builds the musl `.node` in `rust:1.96-alpine`, 3.0 MB release, about 1 min): node:22-alpine v22.24.0, express-rs `npm i --offline` of the 2 tarballs (1,484 KiB) 1,243 ms and 1,484 ms in two runs (<5 s), one request `200 {"id":"7"}`. fulmine.js 5.34.4: `npm i` without git exits 254 (`spawn git ENOENT`); with git added it installs in 18 s and `require` works, but starting a server throws "This version of uWS.js (v20.70.0) supports only Node.js versions 22, 24 and 26 on (glibc) Linux ...". Single runs; the install time is network-light (offline cache) but not an official number.
- [x] AC-5 [local]: The measured row for each of the four FR targets is copied into [functional-requirements.md](../functional-requirements.md) with commit, CPU and flags. proof: diff of `docs/functional-requirements.md` — Evidence: 2026-12-09, official `npm run bench` at `bed6917`, rows copied with commit, CPU, load and flags into the FR doc suite table; raw `bench/results/20261210-060703-workloads-bed6917.json` and `...-060827-alpine-install-bed6917.json`.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Positioning suite | `npm run bench` → `bench/workloads.sh` → `bench/workloads-app.mjs` | Extends RX-03 suite; replaces the RX-05 `benchmarks/run.mjs` plan | AC-1 |
| SSE workload | `bench/workloads.sh sse-10k` → `bench/sse-hold.mjs` | Reuses RX-08 script | AC-1 |

## Decisions

- 2026-12-09 (agent, review fix): `stop` in `bench/workloads.sh` kills the process group, then waits until the group is gone and the port refuses connections. Reason: the next target bound the same port while the old server was dying, exited 0 right after `ready`, and `set -e -o pipefail` aborted the suite silently (12 of 12 runs of `npm run bench -- hello json-post` before the fix, 0 of 5 after). `row` also checks the server is alive after the timed run and prints the row, target and server log if it died.

- 2026-12-09 (agent): first local head-to-head (scratch harness, not this suite): express-rs vs fulmine.js = hello 0.39x, JSON POST 0.42x, CORS + gzip 0.97x, static 1.41x. Details in PRD-RX-20 Context. This suite replaces that harness.

- 2026-12-09 (agent): one benchmark harness. RX-13 owns `npm run bench`. RX-05 AC-3 runs it unchanged. Reason: two harnesses drift apart and print different numbers.
- 2026-12-09 (agent): the competitor is `fulmine.js`, as the FR doc names it. Reason: it claims "up to 17x" with the same drop-in pitch, so it is the comparison a launch reader makes.
- 2026-12-09 (João, architecture adopted): [dual-lane hybrid](../architecture.md). Until the PRD-RX-22 cutover, every express-rs row runs on both lanes (`LANE=tokio`, `LANE=uv`), so each lane PRD measures its own gain.

- 2026-12-09 (agent, RX-13 build): official numbers are not taken in this build. The machine ran at load 7 to 9 of 24 threads. Smoke runs (`DUR=2 RUNS=1`) prove the suite works; they are labeled smoke everywhere. The orchestrator runs `npm run bench` on a quiet machine, then closes AC-5. Reason: the PRD asks for numbers with CPU and flags on a measurement-grade run.
- 2026-12-09 (agent): `bench/workloads.sh` no longer runs `napi build`. It copies `lib/`, `index.js` and the release `.node` into a temp snapshot, links `node_modules`, and loads express-rs from there (`EXPRESS_RS_DIR`). It refuses a `.node` over 20 MB (a debug build is about 49 MB). Reason: the PRD's binary-isolation rule; a build inside the script would also replace the file under test. Run `npm run build` first. `bench/gc.sh` and `bench/gate.sh` still rebuild; that is out of scope.
- 2026-12-09 (agent): the old `static`, `json` and `api` suite rows are gone from `workloads.sh`; `static-br` (static + compression), `json-post` and `realistic-stack` replace them and add fulmine. `workloads-app.mjs` keeps the three old app names only because the performance-loop profile recipe starts them directly. The dashboard still reads old and new `workloads` result files: new rows keep `express`/`expressRs` with `rps`, `p99Ms`, `errors`, and add `fulmine` and `rssMb`. `equal-core` and `sse-10k` go in top-level `equalCore` and `sse` keys, not in `workloads`, because the dashboard's worst-row tile reads `express.rps` from every row of `workloads`.
- 2026-12-09 (agent): per-target stacks. express: express@5.3.0 + npm `cors`, `compression`. express-rs: its native `express.cors`, `express.compression`, `express.json`, `express.static`; npm `helmet`, `cookie-parser`, `morgan`. fulmine: its own `express.json`, `express.compression`, `express.static`; npm `cors` (fulmine ships no cors), `helmet`, `cookie-parser`, `morgan`. Reason: each target runs the best stack it ships, as the PRD says. One app file per workload; the import picks the package.
- 2026-12-09 (agent): fresh body per request on every route: each handler returns a per-process hit counter or the parsed input (`:id`, `?q`, cookie, JSON body). fulmine compiles simple handlers into static responses (its README), and a counter keeps it from doing so, as AGENTS.md rule 3 requires.
- 2026-12-09 (agent): pass/fail goals come from the FR doc (static >=15x express, JSON POST >=5x and p99 <=0.5x, SSE RSS <=0.4x, Alpine <5 s) and the architecture "Realistic targets" (hello >=0.9x fulmine, 1,000 routes >=1.0x, static >=1.0x). Rows with no stated target (realistic-stack) use >=1.0x of fulmine; `json-post@1c` uses 0.9x of fulmine for "competitive". Any non-2xx or socket error fails the row. The suite reports a miss and exits 0.
- 2026-12-09 (agent): pinned rows use `taskset`: the server gets the first thread of the first N cores (N=4, env `CORES`), oha gets the next 4 cores (env `OHA_CPUS`). `json-post@4c` runs fulmine as one process (its default), because the FR claim is "express-rs wins on 4+ cores"; the `equal-core` row gives fulmine `cluster: N` on the same cores and reports RPS per GiB of summed RSS over the server's process group.
- 2026-12-09 (agent): `LANE` is a label only. It is printed under the table and stored in the result JSON (default `tokio`). The uv lane does not exist, so nothing else changes.
- 2026-12-09 (agent): `alpine-install` builds the musl binary in `rust:1.96-alpine` (no zig, `RUSTFLAGS=-C target-feature=-crt-static`, `cargo build --release --locked`, own target dir, about 1 min), packs the package and an `express-rs-linux-x64-musl` platform tarball by hand (the root `files` list excludes the `.node`), and installs both offline after a warm-cache run. `MUSL_NODE=<path>` skips the build. fulmine.js is tried twice in the same container: without git, then after `apk add git`. Reason: both are real user paths and the FR doc claims fulmine fails on musl.
- 2026-12-09 (agent): `npx biome check .` fails only on `README.md` (table alignment, present at HEAD 84726e7 before this work). Not fixed here: README is outside this PRD's files and the main tree is editing it. `biome check bench test package.json` is clean.
- 2026-12-09 (agent): smoke fact for the PRD-RX-20 and RX-15 owners: in the smoke run express-rs was slower than stock express on `realistic-stack` (0.76x) and about equal on `routes-1000` (1.09x), and fulmine's `cluster: 4` reached 8x the RPS of one express-rs process on 4 cores. Single 2 s runs under load; confirm in the official run.
- 2026-12-10 (agent, pure-rows, owner decision 20:20): added the official rows `hello-pure` and `routes-pure` for all four targets. The existing `hello` and `routes-1000` rows are unchanged. Same requests as their twins (`GET /users/42?q=x`; `GET /r987/42` of 1,000 routes). The handlers hold no captured state, so RX-25 route lowering can apply on express-rs: `(req, res) => res.json({ id: req.params.id, q: req.query.q, n: Math.random() })`, and for `routes-pure` a handler built with `new Function` per route (`return (req, res) => res.json({ route: <i>, id: req.params.id, n: Math.random() })`), so the route number is a literal and `Function.prototype.toString` returns plain arrow source. The per-request value is `Math.random()` (Rule 3: unique per request; `Date.now()` repeats within 1 ms at 300k RPS). Go uses `rand.Float64()`. Goal: vs fulmine >= 1.0x. The dashboard subtitle reads "closure-free handler (route lowering applies on express-rs)". Check: `node --test test/bench/fairness.test.mjs` passes 50/50 (the 8 new tests cover the four targets). No benchmark numbers recorded here: the coordinator runs the official sweep. Open point for RX-25: its analyzer rejects `Math.random()` today and accepts `Date.now()`; until it accepts `Math.random()` these rows stay in V8.

## Execution Phases

#### Phase 1: Three targets, four workloads
**Status:** DONE (smoke-proven)
**Files:** `bench/workloads.sh`, `bench/workloads-app.mjs`, `bench/sse-hold.mjs`, `package.json`, `test/bench/routes.test.mjs`
**Implementation:** add the `fulmine` target and the `static-br`, `json-post` and `sse-10k` workloads. Add p99 and RSS columns. Wire `npm run bench`.
- [x] Suite prints the full table for three targets. proof: `node --test test/bench/routes.test.mjs && npm run bench` — covers AC-1, AC-2, AC-3.

#### Phase 2: Alpine install and record
**Status:** DONE
**Files:** `bench/alpine-install.sh`, `docs/functional-requirements.md`
**Implementation:** build the musl binary, `npm pack` both packages, time `npm i` in `node:22-alpine`, serve one request. Try `fulmine.js` in the same container. Copy the four rows into the FR doc.
- [x] Alpine row done (AC-4); FR doc numbers from the official run (AC-5). proof: `npm run bench -- alpine-install` — covers AC-4, AC-5.
