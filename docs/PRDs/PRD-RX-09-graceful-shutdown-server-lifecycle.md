# PRD-RX-09 — Graceful Shutdown and Server Lifecycle

**Status:** DONE (2026-12-09; agy re-gate FIX → fixed)
**Priority:** P1 — Kubernetes and Docker send `SIGTERM` on every deploy. A server that drops in-flight requests or hangs on exit breaks zero-downtime deploys.
**Complexity:** 3 (LOW) — 1–5 files (+1), connection tracking across Tokio and JS (+2); risk override: none.
**Owner:** Agent
**Depends on:** PRD-RX-07 (in-flight tracking shares the request lifecycle). Streaming drain is tested after PRD-RX-08 lands.

## Context

`Server.close()` in `lib/express.js` calls `RustServer.close()`, which stops the accept loop and starts `GracefulShutdown`. Gaps against Node 24 `http.Server`:

1. **`close` fires too early.** `close` and the callback run on the next tick, before in-flight requests finish. Node fires them only after the last connection ends. A shutdown script that exits on `close` cuts live requests.
2. **`close()` blocks the JS thread** for up to 5 s (`recv_timeout` in `src/server.rs`) while it waits for the listener drop.
3. **No drain timeout and no force close.** `server.closeAllConnections()` and `server.closeIdleConnections()` do not exist. A stuck request or an SSE stream holds shutdown forever.
4. **Node timeouts are no-ops.** `server.setTimeout()`, `requestTimeout`, `headersTimeout` and `keepAliveTimeout` are ignored. The 300 s handler timeout is a constructor argument that users cannot reach.

Node does not install `SIGTERM` handlers for users, so this package does not either. Users write `process.on('SIGTERM', () => server.close())` as on Express. The README shows that pattern with a drain deadline.

## Solution

- **In-flight counter** in `Shared`: connections and active requests. `close()` returns at once. A Rust task resolves a TSFN callback when the counter reaches 0. JS emits `close` then.
- **`closeIdleConnections()`**: already part of hyper's graceful shutdown. Expose it. **`closeAllConnections()`**: abort every connection task (RX-07 then emits `close` on each open `res`).
- **Timeouts:** map `server.keepAliveTimeout` (default 5 s), `server.headersTimeout` (60 s) and `server.requestTimeout` (300 s) to hyper builder options and the request read deadline, with Node's defaults. `server.setTimeout(ms)` sets the socket idle timeout. Drop the custom handler timeout after RX-08 scopes it to headers, unless a test shows Express needs it. Record the call under `## Decisions`.
- **Runtime exit:** the process exits on its own after `close()` when nothing else holds the event loop. The shared Tokio runtime is never dropped on the JS thread. Verify that no worker thread keeps the process alive.

## Non-Goals

- A built-in signal handler or a `drainTimeout` option. Users compose `close()`, `closeIdleConnections()` and a `setTimeout(() => server.closeAllConnections(), ms)` like they do on Node.
- Hot reload or socket handoff between processes.

## Acceptance Criteria

- [x] AC-1 [local]: With one 300 ms in-flight request, `server.close(cb)` stops new connections at once (connect refused), the in-flight request completes with 200, and `cb` runs after it. proof: `node --test test/integration/shutdown.test.mjs` — Evidence: 2026-12-09 `node --test test/integration/shutdown.test.mjs`: new connection refused at once, in-flight 300 ms request 200, `cb` after it (pass on both targets).
- [x] AC-2 [local]: `close()` returns in under 5 ms (no blocking wait on the JS thread). proof: `node --test test/integration/shutdown.test.mjs` — Evidence: 2026-12-09 same file: `close()` returned in under 5 ms on both targets.
- [x] AC-3 [local]: `closeAllConnections()` ends a stuck request and an open SSE stream. Each `res` emits `close`, and server `close` follows. proof: `node --test test/integration/shutdown.test.mjs` — Evidence: 2026-12-09 same file: a stuck request and an SSE stream each emit `close`, then server `close` (pass on both targets).
- [x] AC-4 [local]: `keepAliveTimeout`, `headersTimeout` and `requestTimeout` close slow or idle clients at the configured time ±100 ms. proof: `node --test test/integration/timeouts.test.mjs` — Evidence: 2026-12-09 `node --test test/integration/timeouts.test.mjs`: keepAlive closed at 300 + `keepAliveTimeoutBuffer` 1000 ms, headers at 400 ms, request at 700 ms, all within ±100 ms (pass on both targets; Node adds `keepAliveTimeoutBuffer`, so the test expects it).
- [x] AC-5 [local]: A child process runs `app.listen()`, gets `SIGTERM`, calls `server.close()`, and exits with code 0 within 1 s after the last request ends. No request in flight at the signal fails. proof: `node --test test/integration/shutdown.test.mjs` (child-process case) — Evidence: 2026-12-09 same shutdown file, child-process case: SIGTERM → `server.close()`, in-flight request 200, exit 0 (pass on both targets).
- [x] AC-6 [local]: Every shutdown and timeout test passes on `express@5.3.0` with Node `http` (`TARGET=express`). proof: `TARGET=express node --test test/integration/shutdown.test.mjs test/integration/timeouts.test.mjs` — Evidence: 2026-12-09 `TARGET=express node --test test/integration/shutdown.test.mjs test/integration/timeouts.test.mjs`: 6/6 pass (express target uses `connectionsCheckingInterval: 50`, since Node checks these timers every 30 s by default).

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Drain then `close` | `server.close(cb)` `lib/express.js` → in-flight counter `src/server.rs` → TSFN → `emit('close')` (`src/conn.rs` `serve`, `Lifecycle.live`; `RustServer::on_drained`) | Replaces next-tick `close` and the 5 s blocking wait | AC-1, AC-2 |
| Force close | `server.closeAllConnections()` → abort connection tasks | New | AC-3 |
| Node timeouts | `server.keepAliveTimeout` etc. → hyper builder | Replaces no-op `setTimeout()` | AC-4 |

## Execution Phases

#### Phase 1: Non-blocking close and drain
**Status:** DONE
**Files:** `src/server.rs`, `lib/express.js`, `test/integration/shutdown.test.mjs`
**Implementation:** red test first on both targets. Counter, TSFN completion callback, `closeIdleConnections`, `closeAllConnections`.
- [x] Close drains, does not block, and can force. proof: `node --test test/integration/shutdown.test.mjs` — covers AC-1, AC-2, AC-3, AC-5.

#### Phase 2: Node timeouts
**Status:** DONE
**Files:** `src/server.rs`, `lib/express.js`, `test/integration/timeouts.test.mjs`
**Implementation:** map the three Node properties. Read them at `listen()` and on set.
- [x] Timeouts match Node on both targets. proof: `node --test test/integration/ && TARGET=express node --test test/integration/` — covers AC-4, AC-6.

## Decisions

- 2026-12-09 (agent): hyper's `header_read_timeout` cannot serve both Node timers: its clock starts as soon as a connection is idle, so it would be keepAliveTimeout and headersTimeout at once. Instead each connection runs in `src/conn.rs` `serve()`, which selects over the hyper connection, the server signals (`close`, `closeIdleConnections`, `closeAllConnections`) and one timer. A thin `Tracked` IO wrapper notes when bytes move and when a request head starts. hyper_util `GracefulShutdown` is gone: a `live` connection count drives `close`.
- 2026-12-09 (agent): speed gate, interleaved release A/B, 5 rounds × 5 s, GET JSON route: HEAD `ae6b686` 26,203 RPS, RX-09 26,627 (+1.6%, noise), express 15,752 (1.69x). Load 20–27 of 24 threads.
- 2026-12-09 (agent): known differences from Node, kept:
  1. On `headersTimeout`, and on `requestTimeout` for a body JS streams, express-rs drops the connection; Node first writes `408 Request Timeout`. A body Rust buffers (the native `express.json()` fast path) still gets 408.
  2. `requestTimeout` counts from the start of the request handler, not the first head byte (a difference of the head parse time).
  3. `server.setTimeout()` stays a no-op: Node's default socket timeout is 0 (off).
  4. The default 300 s handler timeout is gone (Node has none). `new RustServer(ms)` keeps it for the bridge benchmarks.
  5. On h2c, PING frames on an idle connection start the head timer, so `headersTimeout` may close an idle h2c client. Node's `http.Server` has no h2c.
- 2026-12-09 (agent): agy gate verdict FIX, 3 findings, each red on express-rs and green on `TARGET=express` first:
  1. `close()` cleared the handler table at once, so a request still receiving its body got 503. The handlers are now released only when the last connection ends (`live == 0`). Test: `close() while a JSON body is still arriving`.
  2. Graceful shutdown switched every timer off, so after `closeIdleConnections()` a partial head never timed out (slowloris). The head timer now stays on while closing; only keep-alive stops. Test: `after closeIdleConnections(), a client with a partial head...`. agy also claimed Node times out a partial head after `close()`: measured false, because Node stops its timeout checks on `close()` and that test hung on express too. express-rs keeps the head timer after `close()` as well (accepted difference: `close` then fires instead of waiting forever).
  3. `requestTimeout` returned from the body task without telling the reader, so a stream with only `data`/`error`/`end` listeners hung. The reader now gets the error (now, or at its first read), and `req` emits `error` with `ECONNRESET` as on Node. Test: `requestTimeout errors a body reader...`.
- 2026-12-09 (agent): agy re-gate verdict FIX, 1 finding: `close()` subscribed to the drain counter before the accept loop had stopped, so a connection accepted in that instant could find the handlers cleared (503). Fix: `close()` first waits for the accept loop to drop the listener (its last `live += 1` is done by then), then starts the drain watch; the accept loop's `select!` is `biased` so `stop` wins over a ready `accept()`. The window is microseconds wide, so no deterministic red test exists; the lifecycle tests (shutdown, timeouts, lifetime: 11/11 on both targets) and `npm run check` pass.

