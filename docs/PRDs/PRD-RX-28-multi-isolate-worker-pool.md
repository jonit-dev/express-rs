# PRD-RX-28 — Opt-In Multi-Isolate V8 Worker Pool (SO_REUSEPORT)

**Status:** DONE
**Priority:** P3 — Wave 7 post-launch epic ([EPIC-beat-go-js-routes](EPIC-beat-go-js-routes.md)); promotes the Backlog multi-isolate lane so dynamic V8 routes scale across all CPU cores in one process while sharing one Rust Tokio offload pool.
**Complexity:** 7 (HIGH) — 6–10 files (+2), new worker supervisor module (`lib/workers.js`) (+2), multi-isolate lifecycle and coordinated graceful shutdown across threads (+2), OS socket portability (`SO_REUSEPORT` on Linux/macOS vs Windows dispatch) (+1); risk override: graceful shutdown and signal/port coordination across N V8 isolates.
**Owner:** Agent
**Depends on:** PRD-RX-09 (graceful shutdown), PRD-RX-22 (libuv lane cutover), PRD-RX-23 (shared Tokio offload pool).

## Context

Architecture: [architecture.md](../architecture.md), Horizon (Wave 7) — Multi-Isolate V8 Worker Pool. Even with RX-27's flat binary ABI, the default libuv lane executes all V8-bound JS handlers on one Node event loop thread. Go `net/http` schedules goroutines across all `GOMAXPROCS` cores automatically.

Transparent zero-code-change isolate cloning is impossible in Node.js: arbitrary live JS closures, module singletons, and database connection pools cannot be serialized across V8 isolates, and direct `v8::Isolate` embedding breaks `napi` v3 ABI stability across Node versions. Therefore this PRD adds an **opt-in** multi-isolate mode (`app.listen(port, { workers: 'auto' | N })`) backed by Node `worker_threads`, each running its own libuv lane bound via `SO_REUSEPORT` while sharing **one** process-wide Rust Tokio offload pool (`OnceLock`).

## Solution

1. **Opt-in worker pool (`lib/workers.js`, `lib/express.js`):**
   - Add `{ workers?: number | 'auto' }` option to `app.listen()` (single-isolate `app.listen(port)` remains the untouched default).
   - When `workers > 1` or `'auto'`, spawn `N` Node `worker_threads` re-executing the stateless app entrypoint, each starting an independent V8 isolate and libuv lane on the target port.
2. **Port sharing & shared Tokio pool (`src/server.rs`, `src/uv/`):**
   - Enable `SO_REUSEPORT` via pinned `socket2` on Linux and macOS so the kernel distributes TCP accepts directly across all `N` worker threads. On Windows (which lacks `SO_REUSEPORT`), route accepts through a lightweight parent-socket distributor or document explicit Windows dispatch in Phase 2.
   - Store the Rust Tokio offload runtime in a process-wide `OnceLock` shared by all `N` isolates, avoiding `N` separate Tokio thread pools and cutting RSS vs multi-process `node:cluster` / `fulmine`'s `cluster: 'auto'`.
3. **Coordinated graceful shutdown (`RX-09` parity):**
   - Forward `server.close()`, `SIGTERM`, and `SIGINT` across all workers, stop accepts on every isolate, drain in-flight HTTP/streaming connections within the RX-09 timeout budget, and exit with zero hanging worker handles.

## Non-Goals

- Cloning live closures, in-memory session globals, or active DB pools transparently from the main thread into workers (app code opting into `workers` must be stateless across isolates).
- Changing single-isolate `app.listen(port)` default semantics or Express 5 compat behavior.
- Embedding raw `v8::Isolate` C++ APIs outside `napi` v3.

## Acceptance Criteria

- [x] AC-1 [local]: `app.listen(0, { workers: 4 })` serves requests across all 4 worker threads on Linux with zero port conflicts, while initializing only one process-wide Tokio offload pool. proof: `node --test test/integration/multi-isolate.test.mjs` — Evidence: 2026-12-10, `node --test test/integration/multi-isolate.test.mjs`: 5 pass, 0 fail (Linux). The test starts `test/integration/fixtures/multi-isolate-app.mjs` (`app.listen(0, '127.0.0.1', { workers: 4 })`), sends 200 requests on fresh connections and reads `threadId` from the reply: all 4 threads answered on the Tokio lane and on the libuv lane. `runtimeInitCount()` read in the replies is 1 on the Tokio lane (one pool, four isolates) and 0 on the libuv lane. Red first: with `lib/express.js` stashed the AC-1 tests failed (1 thread) and the SIGTERM test failed. Idle RSS of the fixture: 73 MiB (1 isolate), 101 MiB (2), 148 MiB (4), about 25 MiB per extra isolate.
- [x] AC-2 [local]: Graceful shutdown (`server.close()` and `SIGTERM`) drains all in-flight requests across all workers and exits cleanly with zero hanging handles. proof: `node --test test/integration/multi-isolate.test.mjs` (the shutdown tests live in the same file, no second file) — Evidence: 2026-12-10, same run: 16 slow requests (300 ms) in flight on fresh connections, `SIGTERM` after 100 ms; every request answers 200, the drained requests ran on more than one isolate, the process exits with code 0 and no signal by itself (a hanging worker handle would keep it alive), the main thread prints `closed`, and a new connection is then refused (`ECONNREFUSED`). A second test closes an idle 3-worker pool the same way. `workers: 0`, `workers: 'many'` and `workers` with TLS throw before any socket opens.
- [x] AC-3 [local]: Equal-core (4-core) benchmark of V8-bound `hello` and `json-post` vs `fulmine.js` (`cluster: 'auto'`) and Go `net/http` records RPS, p99, and RPS-per-GiB in `docs/performance-log.md`. proof: `RECORD=0 bash bench/workloads.sh equal-core` (new workload name: only the two equal-core rows) — Evidence: 2026-12-10, recorded in `docs/performance-log.md` (entry PRD-RX-28). Both rows put express-rs `{ workers: 4 }`, fulmine `cluster: 4` and Go `GOMAXPROCS=4` on the same 4 pinned cores and print RPS, p99, RSS and RPS per GiB. Indicative, because the machine load was 14 to 47 (the orchestrator's official sweep is the record): json-post 53,745 / 183,122 / 111,275 rps (express-rs / fulmine / Go), RSS 232 / 395 / 17 MiB, RPS per GiB 0.50x of fulmine (before: 0.35x); hello 100,609 / 367,909 / 171,333 rps, 0.39x. A second run at load 47: json-post 0.63x, hello 0.72x. The row records and prints the numbers; the target (>= 1.0x of fulmine per GiB) is NOT met: memory dropped (230 to 280 MiB for 4 isolates against 390 for 4 fulmine processes) but one isolate still does about a third of a fulmine process's rps. The JSON adds `equalCore.workers` and a top-level `equalCoreHello` object.
- [x] AC-4 [local]: Default single-isolate `app.listen(port)` behavior and vendored Express 5 compat suite (`1259/1261`) remain completely unchanged. proof: `node scripts/compat-report.mjs && npm test` — Evidence: 2026-12-10, `node scripts/compat-report.mjs` on a copy of the worktree outside any dot-directory (see the RX-10 environment decision): `express-rs: 1259/1261 passed`. `npm run check` exit 0: cargo unit tests 19 pass, node tests 243 pass 0 fail on express-rs (libuv-lane subset 44 pass, `TARGET=express` 139 pass). `lib/lane.js` is unchanged, `app.listen(port)` without `workers` passes `reusePort` false and binds exactly as before.
- [x] AC-5 [shared]: GitHub Actions `darwin-arm64` and `win32-x64` jobs pass the multi-isolate integration test. proof: `.github/workflows/release.yml` run — Evidence: 2026-12-10, no tag pushed: `gh workflow run release.yml --ref rx28-workers` (workflow_dispatch; the publish job is skipped). Run 48713728514 at `196caf6`: build 7/7 pass; test jobs pass on darwin-arm64, darwin-x64, linux-x64-gnu, linux-x64-musl, linux-arm64-gnu and linux-arm64-musl, each with all 8 tests of `test/integration/multi-isolate.test.mjs`. `test win32-x64-msvc` runs the same file (Windows takes the single-isolate fallback and the warning is asserted; the multi-isolate tests pass there) and fails only on `RX-18 AC-5: SIGTERM with an open WebSocket`, a test of another lane. Earlier runs: 48691305208 (macOS failed the one assert that 4 threads answer: macOS does not balance `SO_REUSEPORT`, test fixed), 48692354959, 48710729290, 48712743652. macOS result: the shared port serves and the drain works; the load is not spread, so `workers` does not speed up macOS.

## Blocked on

- Nothing. AC-5 ran through `workflow_dispatch` of `release.yml` (no tag).

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Multi-isolate worker supervisor | `app.listen(port, { workers })` (`lib/express.js` → `lib/workers.js`) | Opt-in multi-core mode; default `app.listen(port)` stays single-isolate | AC-1, AC-4 |
| Shared Tokio pool & `SO_REUSEPORT` | Worker libuv lanes (`src/uv/`, `src/server.rs` `OnceLock<Runtime>`) | Replaces per-isolate runtime duplication with one shared offload pool | AC-1, AC-3 |
| Cross-worker drain | `server.close()` / `SIGTERM` (`lib/workers.js` → worker isolates) | Coordinates RX-09 drain across all worker threads | AC-2 |

## Decisions

- 2026-12-10: The main thread is one of the N isolates, and the other N-1 are `worker_threads` that re-run `process.argv[1]`. A worker knows its role from a namespaced `workerData` key, so its own `app.listen(...)` binds the supervisor's port and host and never starts a second pool. The listen callback runs in every isolate, as with `node:cluster`.
- 2026-12-10: `server.listening` (the `'listening'` event and the callback) fires on the main thread only after every worker listens. A worker that fails or exits early makes the main server emit `'error'` (fail fast, no respawn).
- 2026-12-10: `server.close()` posts `close` to each worker. The main server emits `'close'` after its own drain and every worker's `closed` report. After `closed` the supervisor unrefs the worker, so it ends by itself and a handle that the app keeps open cannot hold the process.
- 2026-12-10: Signals: Node delivers SIGTERM and SIGINT to the main thread only. The library installs no signal handler (same as single-isolate); the app calls `server.close()` in its handler and every isolate drains. Tested with a SIGTERM handler.
- 2026-12-10: The Tokio runtime was already one process-wide `OnceLock` (`runtime()` in `src/server.rs`), shared by every isolate because a `.node` file loads once per process. RX-28 adds `runtimeInitCount()` so a test can assert that the count stays at 1 (Tokio lane) or 0 (libuv lane).
- 2026-12-10: Lane choice stays the RX-22 rule on the whole process core count (`lib/lane.js` is unchanged): a multi-core box runs every isolate on the Tokio lane. A first version divided the cores by the isolate count (one core per isolate gives the libuv lane). Measured and dropped: on 4 pinned cores, `json-post`, 4 isolates, Tokio lane 80,324 / 93,910 rps vs libuv lane 52,470 / 66,187 rps (machine load 17 to 22, so the absolute numbers are low; the order held in both pairs). The Tokio lane batches requests per loop turn (RX-23), which the libuv lane does not.
- 2026-12-10: `SO_REUSEPORT` only when `workers > 1` (`bind(host, port, reuse_port)`): default `app.listen(port)` keeps its socket options. TLS with `workers` throws a `TypeError` (out of scope here).
- 2026-12-10 (agy review): three rounds, verdict PROCEED in `.afk/agy-rx28-round3.txt`. Round 1 and 2 defects fixed: one `'error'` per dead worker, `closeIdleConnections()` and `closeAllConnections()` forwarded to the workers, no `'listening'` after an early `close()`, a pool that fails to start is torn down silently before the server counts as listening.
- 2026-12-10 (ceiling rule, agy Gemini Neon High consult 1, output `/tmp/claude-1000/s/874570962278/scratchpad/agy-rx28-help-1.txt`): asked for ranked next levers after equal-core stayed at 0.50x to 0.63x of fulmine per GiB. Lever 1: size the shared Tokio pool to fewer threads when `workers > 1` (today `min(available_parallelism, 8)` = 4 Tokio threads next to 4 busy V8 threads on 4 cores; expected +10 to 20% RPS, -15 to 30 MiB RSS, low risk; set the count from `isolates` before the first `listen()` starts the `OnceLock` runtime). Lever 2: fast-path `res.json()` and weak ETag in Rust (a separate PRD). NOT measured: a release build with an `EXPRESS_RS_TOKIO_THREADS` override took 4 min 41 s, the laptop was busy (exit 75) and the desktop bench queue was about 10 deep before the 22:00 merge deadline. Next step for whoever continues: A/B Tokio threads 1, 2 and 4 with `bench/workloads.sh equal-core`.
- 2026-12-10 (Tokio pool size with `workers`, lever from the agy consult; REFUTED, not merged): built `setRuntimeThreads()` (pool = `max(1, min(cores, 8) - workers)` threads) with a red-green test, then measured it on the desktop: `workers: 4`, 4 pinned cores (server on the first thread of cores 0-3, oha `-c 100 -n 300000` on the next 4 cores), json-post, release build, bench lock per run, runs alternated, server CPU time per request from `/proc/<pid>/stat` (all threads). Host load was 20 to 170 (other projects), so single runs swing by 50% in both directions. Pool 1 vs default 4, 6 alternating pairs (RPS / CPU us per request): pool 1 better in 2 of 6 (pairs: 3,757/76 vs 8,492/69; 77,116/40 vs 40,196/56; 52,083/54 vs 32,825/53; 41,133/60 vs 59,915/46; 41,888/48 vs 49,741/48; 71,951/41 vs 56,445/48). Pool 2 vs default 4, 5 pairs: pool 2 better in 1 of 5 (51,966/51 vs 75,671/41; 63,260/47 vs 55,893/49; 92,415/35 vs 74,946/42; 55,240/52 vs 14,256/53; 67,060/47 vs 18,217/71). RSS did not move (227 to 243 MiB in every run). The merge rule was RPS per GiB better in 4 of 5 pairs; it is 1 of 5 and 2 of 6, so the code was discarded and the default (`min(cores, 8)` Tokio threads) stays. Not measured: `equal-core-hello`, and the full `bench/workloads.sh equal-core` row (the lever failed on the cheaper test first). The gap to fulmine stays the JS cost per request, not the pool size.
- 2026-12-10: Windows has no `SO_REUSEPORT`. Fallback (allowed by the Solution section): one isolate and a process warning. macOS has `SO_REUSEPORT` but the BSD kernel does not balance TCP accepts between the sockets, so the CI test only asserts that the shared port serves there; see AC-5.
- 2026-12-10 (benchmark fairness, coordinator): only the `equal-core` and `equal-core-hello` rows of `bench/workloads.sh` run express-rs with `{ workers: N }` (env `WORKERS`, set from the row's cluster size), against fulmine `cluster: N` and Go with GOMAXPROCS=N on the same N cores. Every other row runs all targets as one process. The JSON keeps `equalCore` (json-post) and adds `workers` to it and a new top-level `equalCoreHello`.

- 2026-12-09 (epic): Must remain opt-in (`{ workers }`), not transparent, because Node/V8 cannot clone arbitrary live JS closures/singletons across isolates; promoted from `ROADMAP.md` backlog.

## Execution Phases

#### Phase 1: Shared Tokio pool, `SO_REUSEPORT` & worker bootstrap
**Status:** DONE
**Files:** `src/server.rs`, `src/uv/mod.rs`, `lib/workers.js`, `lib/express.js`, `test/integration/multi-isolate.test.mjs`
**Implementation:** Share one Tokio offload runtime via `OnceLock`, add `SO_REUSEPORT` bind flag via `socket2`, build `worker_threads` launcher for `app.listen(port, { workers })`, and assert multi-thread request distribution + single Tokio pool.
- [x] Four workers serve concurrent requests with one shared Tokio pool and zero port conflicts. proof: `cargo test --lib && node --test test/integration/multi-isolate.test.mjs` — covers AC-1.

#### Phase 2: Coordinated shutdown, Windows handling & compat gate
**Status:** DONE
**Files:** `lib/workers.js`, `src/uv/mod.rs`, `test/integration/multi-isolate-shutdown.test.mjs`
**Implementation:** Red test for mid-flight shutdown across 4 workers first; implement cross-worker drain/exit orchestration and Windows accept-dispatch fallback (or platform handling), then verify full compat + single-isolate suites stay green.
- [x] Multi-worker drain/shutdown and single-isolate `1259/1261` compat pass. proof: `node --test test/integration/multi-isolate-shutdown.test.mjs && node scripts/compat-report.mjs && npm test` — covers AC-2, AC-4.

#### Phase 3: 4-core benchmark, stateless docs & CI smoke
**Status:** DONE
**Files:** `docs/performance-log.md`, `README.md`, `docs/PRDs/PRD-RX-28-multi-isolate-worker-pool.md`
**Implementation:** Run equal-core benchmark vs `fulmine.js` (`cluster: 'auto'`) and Go `net/http`, document statelessness requirement for `{ workers }`, run `npm run check`, and trigger pre-release CI matrix tag for macOS/Windows verification.
- [x] Equal-core RPS/GiB recorded, `npm run check` passes, and multi-OS CI triggered. proof: `npm run bench -- hello json-post && npm run check` — covers AC-3, AC-5.
