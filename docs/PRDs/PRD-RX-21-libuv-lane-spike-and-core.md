# PRD-RX-21 — libuv Lane: Spike and Core (Layer 2)

**Status:** IN PROGRESS — Phase 1 (spike) done 2026-12-09, go on AC-1; Phases 2-3 open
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

- [x] AC-1 [local]: One `.node` binary built once serves a request on Node 22, 24 and 26 on linux-x64-gnu and linux-x64-musl (`node:*-alpine`). proof: `scripts/uv-abi-smoke.sh` — Evidence: 2026-12-09, one glibc .node (release, 3.0 MB) built once: Node 22.22.0, 24.22.1, 26.13.1 each served `GET /users/7?q=a` 200 on the uv lane; one musl .node (rust:1.96-alpine) served 200 on node:22-alpine (v22.24.0) and node:24-alpine (v24.24.0). No version or libc failed. aarch64 and other Node minors not run.
- [ ] AC-2 [shared]: The `win32-x64` and `darwin-arm64` matrix jobs load the binary and serve a request on the libuv lane. proof: GitHub Actions `release.yml` run on a pre-release tag — actor: agent pushes the tag — Evidence: pending.
- [ ] AC-3 [local]: hello RPS on the libuv lane is ≥1.0x `fulmine.js` in the same interleaved run, one process each. proof: `npm run bench -- hello` — Evidence: partial. Phase 1 smoke (`bench/uv-ab.sh`, below) compares only with Express and the Tokio lane: hello@1core uv = 1.22x Express, 1.36x Tokio lane. The `fulmine.js` row waits for Phase 3.
- [ ] AC-4 [local]: JSON POST RPS on the libuv lane is ≥1.0x `fulmine.js` in the same run. proof: `npm run bench -- json-post` — Evidence: pending.
- [ ] AC-5 [local]: The profile of hello on the libuv lane shows the share of hyper's dispatcher, recorded in `docs/performance-log.md`. proof: `node bench/profile-top.mjs hello` — Evidence: pending.
- [ ] AC-6 [local]: A panic injected in a libuv read callback (test-hooks build) closes only that connection; 1,000 parallel requests on other connections all succeed. proof: `node --test test/integration/uv-panic.test.mjs` — Evidence: pending.
- [ ] AC-7 [local]: The RX-02 routing, middleware and error tests and the RX-10 `AsyncLocalStorage` test pass on the libuv lane. proof: `LANE=uv node --test test/integration/routing.test.mjs test/integration/middleware.test.mjs test/integration/errors.test.mjs test/integration/async-context.test.mjs` — Evidence: Phase 1 partial (`npm run test:uv`): 13 pass, 1 skipped, 0 fail. The skip is the async-context `drain` test: streamed replies answer 501 on the spike (RX-22).

## Blocked on

- AC-2 needs hosted runners for Windows and macOS. Unblocked by the agent pushing a pre-release tag (RX-05 workflow); no human step.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| libuv lane | `app.listen(port)` → `src/uv/` listener on `napi_get_uv_event_loop` → hyper `http1` poll → compiled route → JS | Coexists with the Tokio lane behind a test-only switch; RX-22 makes it the plain-HTTP default and deletes the switch | AC-3, AC-7 |

## Decisions

- 2026-12-10 (agent, agy Neon High gate on `31a5660`: FIX, 5 findings; all addressed):
  1. Read buffer: `Io::on_read` now drops consumed bytes before it appends, so the buffer holds unread bytes only (bounded by `HIGH_WATER + SCRATCH`). agy reported growth with a pipelining client; two local probes (24- and 40-request windows, 40k requests) did not reproduce it on the old build (same RSS as the fixed build), so there is no red test. The compaction stays: it is cheap and makes the bound hold by construction.
  2. `napi_ref` ownership: `UvServer` owns its reference and releases it in `close()`, `set_fallback()` and a custom finalizer; each started `Server` takes its own reference, so neither deletes the other's; early `start()` errors delete the server's reference and the async context. Test: "an app whose listen() fails (EADDRINUSE) can be garbage collected" (red before: 10 of 10 apps stayed alive; green: at most 1, the same as the Tokio lane).
  3. Panics: `in_poll` is cleared by an RAII guard (unwind included); a panic in `on_async` or `on_write` closes that connection; `on_write` is guarded end to end. Not testable without a panic hook in the release build: AC-6 (Phase 2) injects one.
  4. A failed `uv_read_start` now reaches hyper as an error instead of parking the connection; `start_reading` no longer restarts an errored socket.
  5. `uv-lane.test.mjs` skips where `UvServer` does not exist (Windows builds) and counts fds through `/dev/fd` on macOS.

- 2026-12-09 (João, architecture adopted): dual-lane hybrid. 2026-12-09 (agent): hyper on libuv, not a custom parser; one binary per platform, not per Node ABI.
- 2026-12-09 (agent): if AC-1 fails because the libuv ABI differs between supported Node versions, stop the lane and record it. A per-ABI binary matrix like µWS is the cost we are trying to beat.

- 2026-12-09 (agent, Phase 1): **uv symbols resolve from the node process at load time.** `src/uv/ffi.rs` declares `uv_*` as `extern "C"` with no import library. The cdylib links with them undefined, as it does with `napi_*`. Handles and requests are opaque buffers sized by `uv_handle_size(UV_TCP=12, UV_ASYNC=1)` and `uv_req_size(UV_WRITE=3)`, reached through `uv_*_get/set_data`. Only `uv_buf_t` is mirrored (cfg per OS). The three handle/req type numbers are libuv's public enum values, unchanged across the libuv in Node 22, 24 and 26.
- 2026-12-09 (agent, Phase 1): **Lane switch.** `UvServer` is a second napi class with the same JS surface as `RustServer` (`setFallback`, `listen`, `close`, `onDrained`, `setRef`, ...). `lib/express.js` builds it when the app has the property `Symbol.for('express-rs.uvLane') === true`. `app.listen()` is unchanged otherwise. `test/integration/_target.mjs` sets it when `LANE=uv` (an env var read by the test helper only, not by the library). RX-22 deletes the symbol check and `UvServer`'s test-only role.
- 2026-12-09 (agent, Phase 1): **Same JS dispatch, no new facades.** The uv lane builds the same `Request` handle (`src/request.rs`, one `AbortSlot::finish` helper extracted from `AbortGuard::drop`) and calls the same `dispatch` closure registered by `setFallback`. The reply comes back through the same `tokio::sync::oneshot` (it needs no runtime). Native stages are not registered (`registerNative` is skipped), so `express.static`, `cors`, `compression` and `json` run their JS layers; the buffered JSON fast path still works because the body is passed pre-buffered.
- 2026-12-09 (agent, Phase 1): **Waker.** The connection's waker sets a dirty flag. `Conn::drive` polls until not dirty, after every libuv event (read, write completion, accept). A wake that arrives outside a poll (a reply sent from a timer) is queued and one per-server `uv_async` (unref'd) drains it. No wake can be lost: `dirty` is set before `in_poll` is read, and `drive` reads `dirty` after clearing `in_poll` (SeqCst).
- 2026-12-09 (agent, Phase 1): **I/O choices.** Reads land in one shared 64 KiB thread-local scratch buffer and are copied into the connection (reading stops at 64 KiB unread, restarts when hyper drains it). Writes try `uv_try_write` first, so a small reply is one syscall and no request allocation; the rest is copied into a `uv_write` request that owns its bytes until its callback. At 64 KiB in flight `poll_write` returns Pending. The handle closes with `uv_close` once hyper has finished and no write is in flight, with no `uv_shutdown` first (a close with unread request bytes can send RST; RX-22 decides if a half-close is needed).
- 2026-12-09 (agent, Phase 1): **JS call.** `napi_open_handle_scope` + `napi_make_callback` with an async context made once per server (`napi_async_init`). The callback scope drains `process.nextTick` and microtasks, so `res.end()` side effects finish before the next poll. A pending exception goes to `napi_fatal_exception` (an uncaught exception, as in Node's own server). The JS `dispatch` already catches handler errors itself.
- 2026-12-09 (agent, Phase 1): **Panic isolation.** Every `extern "C"` callback that runs more than a `free` or a drop of plain data runs in `catch_unwind`: the read, write-done, connection, async, close and listener-close callbacks. `on_alloc` (thread-local buffer), `on_refused` and `on_async_closed` (free, Arc drop) have no panicking code and are not wrapped. In a connection callback a panic closes that connection only (`guarded`). Not yet tested by an injected panic: that is AC-6 (Phase 2), which must also inject one in a close callback.
- 2026-12-09 (agent, review fix): **Finished connection with queued writes.** `drive()` returned early once hyper was done, so `maybe_close()` never ran after the last `write_done` and the handle, fd and `Conn` leaked (8 MB reply with `Connection: close`: client got every byte, socket never closed; 10 RST mid-download: +10 fds). `drive()` now retries `maybe_close()` when done. Regression test in `uv-lane.test.mjs` (8 MB close + 10 aborted downloads, fd count back to baseline); red before the fix (the server never closed and `close()` never drained), green after.
- 2026-12-09 (agent, review notes for Phase 2): (1) a failed `listen()` runs `check_drained`, which deletes the handler ref that `UvServer` still holds: a retry on the same object would use a deleted ref. (2) `UvServer` has no finalizer: the ref leaks if it is never listened or closed. (3) `uv_close` without `uv_shutdown` can RST and truncate a reply while unread request bytes remain (large rejected uploads). (4) hyper `max_buf_size(16 KiB)` also caps the write buffer, so big replies go out in many small writes (throughput only).
- 2026-12-09 (agent, Phase 1): **Spike limits, as the task allows.** Streamed replies (`write` then later `end`, `flushHeaders`) answer 501 and the server carries on. Request bodies are buffered to 1 MiB (413 above). No keepalive/headers/request timeouts, no disconnect events (`req.on('close')` never fires on a client abort), `closeIdleConnections` and `setTimeoutMs` are no-ops, `closeAllConnections` closes at once. `server.close()` uses hyper's graceful shutdown: idle keep-alive connections end now, busy ones after their response. Connection errors close silently.
- 2026-12-09 (agent, Phase 1): **AC-2 needs (not built).** macOS: napi-build already links with `-undefined dynamic_lookup`, so the same load-time resolution should work; `UV_EAGAIN` (-35) and the BSD `sockaddr` layout are already cfg'd. Unverified until the darwin-arm64 job runs. Windows: `src/uv` is `#[cfg(unix)]` today so the crate still builds there. MSVC has no undefined-symbol resolution at load, so `uv_*` need either an import library made from node's `node.lib` (it exports them) or lookup of each symbol from the host module at load, as napi-sys's `load_symbol` does for `napi_*`. Also needed: `into_raw_socket` plus `uv_tcp_open(SOCKET)` (`uv_os_sock_t` is 64-bit), `UV_EAGAIN` = -4088 (already cfg'd), the Windows `uv_buf_t` order (already cfg'd). The `win32-x64` job proves it (RX-05 workflow).
- 2026-12-09 (agent, Phase 1): **Bimodal Tokio lane at one core.** In the pinned rows the Tokio lane sometimes runs at about 43k req/s and sometimes at about 22k with the same binary (2 of 5 rounds fast). Medians are reported as measured; the uv lane stayed within 29.7k-31.0k in every round. The cause (probably which cores the V8 thread and the one Tokio worker share) is not investigated; Phase 3 should use more rounds.

## Execution Phases

#### Phase 1: Spike — hello on libuv
**Status:** DONE 2026-12-09 (branch rx21-uv). Go: AC-1 holds on 3 Node versions and 2 libcs; uv@1core beats Express and the Tokio lane.
**Files:** `src/uv/{mod,ffi,stream,conn}.rs`, `src/lib.rs`, `lib/express.js`, `lib/panic.js`, `scripts/uv-abi-smoke.sh`, `bench/uv-ab.sh`, `test/integration/{uv-lane.test.mjs,_target.mjs}`
**Implementation:** bindings, `UvStream` adapter, one hello route through `napi_make_callback`. Go/no-go on AC-1 and a first hello number.
- [x] Spike runs on three Node versions and two libcs, hello measured. proof: `scripts/uv-abi-smoke.sh && bench/uv-ab.sh` — covers AC-1, AC-3 (partial).

**Phase 1 smoke A/B** (`bench/uv-ab.sh`, hello `GET /users/42?q=x` with a fresh JSON body per request; Ryzen 9 5900X, Node 24.22.1, release .node, `oha -c 100 -z 5s`, 5 interleaved rounds with the target order rotated, machine shared, load 5-7: **smoke, not an official run**). Pinned: server on cpu 0 via `taskset -c 0`; oha on cpus 16-23 in both modes.

| Server | Express | Tokio lane | uv lane | Tokio / Express | uv / Express | uv / Tokio |
|---|---|---|---|---|---|---|
| unpinned (median req/s) | 25,276 | 50,768 | 30,780 | 2.01x | 1.19x | 0.58x |
| 1 core (median req/s) | 24,579 | 22,239 | 30,355 | 0.89x | **1.22x** | **1.36x** |

Ratios are medians of the same-round ratios. Unpinned, the Tokio lane wins because its sockets use many cores; the uv lane is one thread (the trade the architecture doc records). Raw rounds: unpinned express/tokio/uv = 25124/48318/29521, 25234/50751/29398, 25913/54315/30780, 25430/50768/30881, 25276/54569/30918; 1 core = 26009/21459/30975, 24526/42915/29677, 24579/44162/30337, 24928/22239/30355, 24535/21458/30872.

#### Phase 2: Core lane
**Status:** NOT STARTED
**Files:** `src/uv/conn.rs`, `src/server.rs`, `lib/express.js`, `test/integration/uv-panic.test.mjs`, `test/integration/_target.mjs`
**Implementation:** compiled-route dispatch with tiers, `catch_unwind` on every callback, `LANE=uv` in the test target helper.
- [ ] Routing, errors, async context and panic isolation pass on the lane. proof: `LANE=uv node --test test/integration/ && node --test test/integration/uv-panic.test.mjs` — covers AC-6, AC-7.

#### Phase 3: Measure
**Status:** NOT STARTED
**Files:** `docs/performance-log.md`, `docs/functional-requirements.md`
- [ ] Parity rows and the dispatcher share recorded. proof: `npm run bench -- hello json-post && node bench/profile-top.mjs hello` — covers AC-3, AC-4, AC-5.
