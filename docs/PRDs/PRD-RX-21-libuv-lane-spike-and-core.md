# PRD-RX-21 — libuv Lane: Spike and Core (Layer 2)

**Status:** NOT STARTED
**Priority:** P1 — only a same-thread lane can take JS-handled routes from the RX-20 target (≥0.6x fulmine) to parity (AC-3, AC-4 open). Starts only on a "go" from RX-20 Phase 1.
**Complexity:** 9 (HIGH) — 6–10 files (+2), new module (+2), V8-thread I/O state and unsafe FFI (+2), crosses the Rust/Node build boundary with libuv symbols on every target (+2), Node ABI integration (+1); risk override: unsafe FFI and process-abort risk in `extern "C"` callbacks.
**Owner:** Agent
**Depends on:** PRD-RX-20 (go/no-go profile, lean objects), PRD-RX-15 (compiled route table and tiers).

## Context

Architecture: [architecture.md](../architecture.md), Layer 2. Today every JS-handled request pays a thread hop: Tokio worker → `ThreadsafeFunction` → libuv wake → JS → channel → Tokio write. µWS calls V8 on the same thread. The libuv lane puts plain HTTP/1.1 sockets on Node's own loop and polls hyper's `http1` connection from libuv callbacks on the V8 thread. The JS handler runs synchronously inside the request poll.

hyper is runtime-agnostic. It needs a `hyper::rt::Read`/`Write` adapter over libuv streams and, for timeouts, a `hyper::rt::Timer`. That keeps hyper's HTTP/1.1 parser and its request-smuggling defenses on the new lane (architecture doc: "Where we differ").

## Solution

- **`src/uv/` module, the only unsafe code:** minimal bindings for `uv_tcp_*`, `uv_read_start`, `uv_write`, `uv_close`, `uv_async_*`, `uv_timer_*`. Every callback body runs inside `catch_unwind`. A panic closes that connection and logs it, like RX-11 AC-3.
- **hyper adapter:** `UvStream` implements `hyper::rt::Read`/`Write`. A waker re-polls the connection future from the next libuv callback. No Tokio runtime on this lane.
- **JS call:** from the request poll, open a handle scope and call the compiled route's JS entry through `napi_make_callback` with the request's async context. Tier 0 routes answer without JS. Tier 2 routes hand work to the Tokio pool (RX-23).
- **Lane choice:** `app.listen()` on a plain HTTP port uses the libuv lane only when the internal switch for this PRD's tests is on. RX-22 owns the cutover. The switch is a test-only constructor argument, not a user option or env var, and RX-22 deletes it.

## Non-Goals

- Behavior parity for disconnect, streaming, shutdown and timeouts (PRD-RX-22).
- TLS and HTTP/2 (Tokio lane, PRD-RX-12).
- A custom `httparse` parser (rejected in the architecture doc unless AC-5 shows hyper's dispatcher as a top cost).

## Acceptance Criteria

- [ ] AC-1 [local]: One `.node` binary built once serves a request on Node 22, 24 and 26 on linux-x64-gnu and linux-x64-musl (`node:*-alpine`). proof: `scripts/uv-abi-smoke.sh` — Evidence: pending.
- [ ] AC-2 [shared]: The `win32-x64` and `darwin-arm64` matrix jobs load the binary and serve a request on the libuv lane. proof: GitHub Actions `release.yml` run on a pre-release tag — actor: agent pushes the tag — Evidence: pending.
- [ ] AC-3 [local]: hello RPS on the libuv lane is ≥1.0x `fulmine.js` in the same interleaved run, one process each. proof: `npm run bench -- hello` — Evidence: pending.
- [ ] AC-4 [local]: JSON POST RPS on the libuv lane is ≥1.0x `fulmine.js` in the same run. proof: `npm run bench -- json-post` — Evidence: pending.
- [ ] AC-5 [local]: The profile of hello on the libuv lane shows the share of hyper's dispatcher, recorded in `docs/performance-log.md`. proof: `node bench/profile-top.mjs hello` — Evidence: pending.
- [ ] AC-6 [local]: A panic injected in a libuv read callback (test-hooks build) closes only that connection; 1,000 parallel requests on other connections all succeed. proof: `node --test test/integration/uv-panic.test.mjs` — Evidence: pending.
- [ ] AC-7 [local]: The RX-02 routing, middleware and error tests and the RX-10 `AsyncLocalStorage` test pass on the libuv lane. proof: `LANE=uv node --test test/integration/routing.test.mjs test/integration/middleware.test.mjs test/integration/errors.test.mjs test/integration/async-context.test.mjs` — Evidence: pending.

## Blocked on

- AC-2 needs hosted runners for Windows and macOS. Unblocked by the agent pushing a pre-release tag (RX-05 workflow); no human step.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| libuv lane | `app.listen(port)` → `src/uv/` listener on `napi_get_uv_event_loop` → hyper `http1` poll → compiled route → JS | Coexists with the Tokio lane behind a test-only switch; RX-22 makes it the plain-HTTP default and deletes the switch | AC-3, AC-7 |

## Decisions

- 2026-12-09 (João, architecture adopted): dual-lane hybrid. 2026-12-09 (agent): hyper on libuv, not a custom parser; one binary per platform, not per Node ABI.
- 2026-12-09 (agent): if AC-1 fails because the libuv ABI differs between supported Node versions, stop the lane and record it. A per-ABI binary matrix like µWS is the cost we are trying to beat.

## Execution Phases

#### Phase 1: Spike — hello on libuv
**Status:** NOT STARTED
**Files:** `src/uv/mod.rs`, `src/uv/stream.rs`, `src/lib.rs`, `scripts/uv-abi-smoke.sh`
**Implementation:** bindings, `UvStream` adapter, one hello route through `napi_make_callback`. Go/no-go on AC-1 and a first hello number.
- [ ] Spike runs on three Node versions and two libcs, hello measured. proof: `scripts/uv-abi-smoke.sh && npm run bench -- hello` — covers AC-1, AC-3.

#### Phase 2: Core lane
**Status:** NOT STARTED
**Files:** `src/uv/conn.rs`, `src/server.rs`, `lib/express.js`, `test/integration/uv-panic.test.mjs`, `test/integration/_target.mjs`
**Implementation:** compiled-route dispatch with tiers, `catch_unwind` on every callback, `LANE=uv` in the test target helper.
- [ ] Routing, errors, async context and panic isolation pass on the lane. proof: `LANE=uv node --test test/integration/ && node --test test/integration/uv-panic.test.mjs` — covers AC-6, AC-7.

#### Phase 3: Measure
**Status:** NOT STARTED
**Files:** `docs/performance-log.md`, `docs/functional-requirements.md`
- [ ] Parity rows and the dispatcher share recorded. proof: `npm run bench -- hello json-post && node bench/profile-top.mjs hello` — covers AC-3, AC-4, AC-5.
