# PRD-RX-07 — Client Disconnect Propagation

**Status:** NOT STARTED
**Priority:** P1 — without it, handlers keep running database queries and LLM calls for clients that are gone. RX-08 streaming depends on it.
**Complexity:** 3 (LOW) — 1–5 files (+1), cross-thread lifecycle state between Tokio and V8 (+2); risk override: none. Rust detection already exists (RX-04), so the work is mostly JS.
**Owner:** Agent
**Depends on:** PRD-RX-02

## Context

**Already done in RX-04 (commit `baa2275`):** an `AbortGuard` on the per-request future in `src/server.rs` marks the request gone when hyper drops the future before the reply. `Request.clientGone` and a lazy, weak `onAbort(cb)` TSFN (`src/request.rs`) report it to JS. `lib/request.js` subscribes only when someone listens for `close`/`error` on `req.socket`. On abort it destroys the socket, sets `req.aborted`, emits `req` `aborted` and socket `close`. The vendored Express suite needed this (`on-finished` listens on the socket).

**Still missing**, against Node 24 semantics:

- `res.on('close')` and `req.on('close')` do not subscribe. A handler that writes `res.on('close', () => ac.abort())` never hears a disconnect. `res` and `req` emit `close` only after `res.end()` (`lib/response.js`).
- `res.writableFinished === false` on an early `close`, `req.destroyed === true`, and the Node event order (`req` `aborted`, `req` `close`, `res` `close`) are not implemented or tested.
- `res.write()`/`res.end()` after a disconnect still call `reply()` into a dropped oneshot instead of returning `false` like Node.
- No dual-target test proves the order, and no stress test proves live handles return to 0. Whether hyper HTTP/1 drops the future while a handler awaits (not only during body read) is unverified.

## Solution

- **Reuse the RX-04 signal.** Move the lazy subscription from `Socket.on` to one shared helper. Call it on the first `close`/`aborted` listener on `req`, `res` or `req.socket` (`newListener` or the same `on` override). One `onAbort` TSFN per request at most. None when nobody listens (Rule 2).
- **Node order and flags.** On the signal: socket destroyed, `req.aborted` (only if the body is not complete), `req` `aborted`, `req.destroyed = true`, `req` `close`, then `res` `close` with `res.writableFinished === false`.
- **Writes after disconnect.** `res.write()` and `res.end()` check `clientGone` and return `false` without calling `reply()`, like Node.
- **No new API.** Users build an `AbortSignal` the Node way (`res.on('close', () => ac.abort())`). The README shows it. Do not add `req.signal`.

## Non-Goals

- Streaming responses (RX-08). This PRD covers the buffered-response path only.
- Detecting a half-closed TCP socket (`FIN` from the client with the request complete). Node keeps those open too.

## Acceptance Criteria

- [ ] AC-1 [local]: A client aborts while a handler awaits a 500 ms timer. `res` emits `close` within 50 ms of the abort with `res.writableFinished === false`. `req.destroyed === true`. proof: `node --test test/integration/disconnect.test.mjs` — Evidence: pending.
- [ ] AC-2 [local]: The same test file runs against `express@5.3.0` on Node `http` (`TARGET=express`) and records the same event order and flags. proof: `TARGET=express node --test test/integration/disconnect.test.mjs` — Evidence: pending.
- [ ] AC-3 [local]: A client aborts mid-upload. `req` emits `aborted` then `close`, and the body stream errors with `ECONNRESET` like Node. proof: `node --test test/integration/disconnect.test.mjs` — Evidence: pending.
- [ ] AC-4 [local]: A route with no `close` listener creates 0 per-request TSFNs over 10k requests. proof: counter assertion in `test/integration/lazy.test.mjs` — Evidence: pending.
- [ ] AC-5 [local]: 10k requests with random client aborts leave 0 live request handles and do not crash. proof: `node --test test/integration/disconnect.test.mjs` (stress case) — Evidence: pending.
- [ ] AC-6 [local]: `oha -c 500 -z 10s -w` on the RX-02 JSON route shows no RPS drop above 3% against the pre-RX-07 commit. Same machine, same flags, CPU model recorded. proof: `bench/gate.sh` — Evidence: pending.

## Risks

- ⚠️ **Unverified: hyper HTTP/1 may not notice a client close while a handler awaits with the body already read.** Phase 1 tests this first (AC-1). If hyper does not drop the future, poll the connection read half for EOF in the accept loop and fire the same `AbortGuard`. Record the result under `## Decisions`.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Disconnect signal | client RST/close → `AbortGuard` `src/server.rs` (RX-04) → `onAbort` TSFN `src/request.rs` → `lib/response.js` emits `close` (fill `file:line`) | Extends RX-04 socket-only signal to `req`/`res` | AC-1, AC-3 |
| Lazy subscription | first `close`/`aborted` listener on `req`, `res` or socket → one `handle.onAbort` | Replaces socket-only subscription | AC-4 |

## Execution Phases

#### Phase 1: Detection check and stress
**Status:** NOT STARTED
**Files:** `test/integration/disconnect.test.mjs`, `src/server.rs` (only if hyper misses the close)
**Implementation:** red test first (AC-1 on both targets). Confirm the RX-04 guard fires while a handler awaits. Stress for leaks.
- [ ] Rust sees every disconnect and JS gets one callback. proof: `node --test test/integration/disconnect.test.mjs` — covers AC-1 (signal part), AC-5.

#### Phase 2: Node-compatible events
**Status:** NOT STARTED
**Files:** `lib/request.js`, `lib/response.js`, `test/integration/lazy.test.mjs`
**Implementation:** shared subscribe helper for `req`/`res`/socket. Node event order and flags. No-op writes after disconnect.
- [ ] Events and flags match Node on both targets, with no cost when unused. proof: `node --test test/integration/ && TARGET=express node --test test/integration/ && bench/gate.sh` — covers AC-1..AC-4, AC-6.
