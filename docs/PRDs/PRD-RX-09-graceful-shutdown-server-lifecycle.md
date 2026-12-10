# PRD-RX-09 — Graceful Shutdown and Server Lifecycle

**Status:** NOT STARTED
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

- [ ] AC-1 [local]: With one 300 ms in-flight request, `server.close(cb)` stops new connections at once (connect refused), the in-flight request completes with 200, and `cb` runs after it. proof: `node --test test/integration/shutdown.test.mjs` — Evidence: pending.
- [ ] AC-2 [local]: `close()` returns in under 5 ms (no blocking wait on the JS thread). proof: `node --test test/integration/shutdown.test.mjs` — Evidence: pending.
- [ ] AC-3 [local]: `closeAllConnections()` ends a stuck request and an open SSE stream. Each `res` emits `close`, and server `close` follows. proof: `node --test test/integration/shutdown.test.mjs` — Evidence: pending.
- [ ] AC-4 [local]: `keepAliveTimeout`, `headersTimeout` and `requestTimeout` close slow or idle clients at the configured time ±100 ms. proof: `node --test test/integration/timeouts.test.mjs` — Evidence: pending.
- [ ] AC-5 [local]: A child process runs `app.listen()`, gets `SIGTERM`, calls `server.close()`, and exits with code 0 within 1 s after the last request ends. No request in flight at the signal fails. proof: `node --test test/integration/shutdown.test.mjs` (child-process case) — Evidence: pending.
- [ ] AC-6 [local]: Every shutdown and timeout test passes on `express@5.3.0` with Node `http` (`TARGET=express`). proof: `TARGET=express node --test test/integration/shutdown.test.mjs test/integration/timeouts.test.mjs` — Evidence: pending.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Drain then `close` | `server.close(cb)` `lib/express.js` → in-flight counter `src/server.rs` → TSFN → `emit('close')` (fill `file:line`) | Replaces next-tick `close` and the 5 s blocking wait | AC-1, AC-2 |
| Force close | `server.closeAllConnections()` → abort connection tasks | New | AC-3 |
| Node timeouts | `server.keepAliveTimeout` etc. → hyper builder | Replaces no-op `setTimeout()` | AC-4 |

## Execution Phases

#### Phase 1: Non-blocking close and drain
**Status:** NOT STARTED
**Files:** `src/server.rs`, `lib/express.js`, `test/integration/shutdown.test.mjs`
**Implementation:** red test first on both targets. Counter, TSFN completion callback, `closeIdleConnections`, `closeAllConnections`.
- [ ] Close drains, does not block, and can force. proof: `node --test test/integration/shutdown.test.mjs` — covers AC-1, AC-2, AC-3, AC-5.

#### Phase 2: Node timeouts
**Status:** NOT STARTED
**Files:** `src/server.rs`, `lib/express.js`, `test/integration/timeouts.test.mjs`
**Implementation:** map the three Node properties. Read them at `listen()` and on set.
- [ ] Timeouts match Node on both targets. proof: `node --test test/integration/ && TARGET=express node --test test/integration/` — covers AC-4, AC-6.
