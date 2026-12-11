# PRD-RX-28 — Opt-In Multi-Isolate V8 Worker Pool (SO_REUSEPORT)

**Status:** NOT STARTED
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

- [ ] AC-1 [local]: `app.listen(0, { workers: 4 })` serves requests across all 4 worker threads on Linux with zero port conflicts, while initializing only one process-wide Tokio offload pool. proof: `node --test test/integration/multi-isolate.test.mjs` — Evidence: pending.
- [ ] AC-2 [local]: Graceful shutdown (`server.close()` and `SIGTERM`) drains all in-flight requests across all workers and exits cleanly with zero hanging handles. proof: `node --test test/integration/multi-isolate-shutdown.test.mjs` — Evidence: pending.
- [ ] AC-3 [local]: Equal-core (4-core) benchmark of V8-bound `hello` and `json-post` vs `fulmine.js` (`cluster: 'auto'`) and Go `net/http` records RPS, p99, and RPS-per-GiB in `docs/performance-log.md`. proof: `npm run bench -- hello json-post` — Evidence: pending.
- [ ] AC-4 [local]: Default single-isolate `app.listen(port)` behavior and vendored Express 5 compat suite (`1259/1261`) remain completely unchanged. proof: `node scripts/compat-report.mjs && npm test` — Evidence: pending.
- [ ] AC-5 [shared]: GitHub Actions `darwin-arm64` and `win32-x64` jobs pass the multi-isolate integration test. proof: `.github/workflows/release.yml` pre-release tag run (actor: agent pushes tag) — Evidence: pending.

## Blocked on

- AC-5 requires hosted GitHub Actions runners for macOS and Windows; unblocked by an agent pushing a pre-release tag via the RX-05 workflow (no human step).

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Multi-isolate worker supervisor | `app.listen(port, { workers })` (`lib/express.js` → `lib/workers.js`) | Opt-in multi-core mode; default `app.listen(port)` stays single-isolate | AC-1, AC-4 |
| Shared Tokio pool & `SO_REUSEPORT` | Worker libuv lanes (`src/uv/`, `src/server.rs` `OnceLock<Runtime>`) | Replaces per-isolate runtime duplication with one shared offload pool | AC-1, AC-3 |
| Cross-worker drain | `server.close()` / `SIGTERM` (`lib/workers.js` → worker isolates) | Coordinates RX-09 drain across all worker threads | AC-2 |

## Decisions

- 2026-12-09 (epic): Must remain opt-in (`{ workers }`), not transparent, because Node/V8 cannot clone arbitrary live JS closures/singletons across isolates; promoted from `ROADMAP.md` backlog.

## Execution Phases

#### Phase 1: Shared Tokio pool, `SO_REUSEPORT` & worker bootstrap
**Status:** NOT STARTED
**Files:** `src/server.rs`, `src/uv/mod.rs`, `lib/workers.js`, `lib/express.js`, `test/integration/multi-isolate.test.mjs`
**Implementation:** Share one Tokio offload runtime via `OnceLock`, add `SO_REUSEPORT` bind flag via `socket2`, build `worker_threads` launcher for `app.listen(port, { workers })`, and assert multi-thread request distribution + single Tokio pool.
- [ ] Four workers serve concurrent requests with one shared Tokio pool and zero port conflicts. proof: `cargo test --lib && node --test test/integration/multi-isolate.test.mjs` — covers AC-1.

#### Phase 2: Coordinated shutdown, Windows handling & compat gate
**Status:** NOT STARTED
**Files:** `lib/workers.js`, `src/uv/mod.rs`, `test/integration/multi-isolate-shutdown.test.mjs`
**Implementation:** Red test for mid-flight shutdown across 4 workers first; implement cross-worker drain/exit orchestration and Windows accept-dispatch fallback (or platform handling), then verify full compat + single-isolate suites stay green.
- [ ] Multi-worker drain/shutdown and single-isolate `1259/1261` compat pass. proof: `node --test test/integration/multi-isolate-shutdown.test.mjs && node scripts/compat-report.mjs && npm test` — covers AC-2, AC-4.

#### Phase 3: 4-core benchmark, stateless docs & CI smoke
**Status:** NOT STARTED
**Files:** `docs/performance-log.md`, `README.md`, `docs/PRDs/PRD-RX-28-multi-isolate-worker-pool.md`
**Implementation:** Run equal-core benchmark vs `fulmine.js` (`cluster: 'auto'`) and Go `net/http`, document statelessness requirement for `{ workers }`, run `npm run check`, and trigger pre-release CI matrix tag for macOS/Windows verification.
- [ ] Equal-core RPS/GiB recorded, `npm run check` passes, and multi-OS CI triggered. proof: `npm run bench -- hello json-post && npm run check` — covers AC-3, AC-5.
