# PRD-RX-07 — Client Disconnect Propagation

**Status:** NOT STARTED
**Priority:** P1 — without it, handlers keep running database queries and LLM calls for clients that are gone. RX-08 streaming depends on it.
**Complexity:** 3 (LOW) — 1–5 files (+1), cross-thread lifecycle state between Tokio and V8 (+2); risk override: none.
**Owner:** Agent
**Depends on:** PRD-RX-02

## Context

Today `res` emits `close` and `req` emits `close` only after `res.end()` (`lib/response.js`, `end()`). When a client drops mid-request, JS never hears about it. The handler runs to completion and `reply()` writes into a dropped oneshot. `req.aborted`, `req.destroyed`, `res.writableFinished === false` on close and `socket.destroyed` never become true.

Node 24 semantics, which Express middleware (`on-finished`, `finalhandler`, `send`) depends on:

- `res` emits `close` once: after `finish` on success, or alone on an early disconnect (`res.writableFinished === false`).
- `req` emits `close` when the request is done or the client is gone. `req.destroyed` becomes `true`.
- The deprecated `req.on('aborted')` and `req.aborted` still exist and fire on a disconnect before the request body completes.

## Solution

- **Rust detection:** a drop guard lives in the `handle()` future in `src/server.rs`. hyper drops the service future when the connection closes before the response goes out. The guard sets an `AtomicBool` on the request and signals JS. A normal reply disarms the guard.
- **Lazy signal (Rule 2):** JS asks for disconnect events only when someone listens. The first `close`/`aborted` listener on `req`, `res` or `req.socket` calls `handle.onClose(cb)` once. That call creates the TSFN for this request. A request with no listener creates no TSFN. If the client is already gone at subscribe time, the callback fires on the next tick.
- **JS facades:** on the signal, set `req.aborted` (only if the body is not complete), `req.destroyed`, `socket.destroyed`, then emit in Node order: `req` `aborted`, `req` `close`, `res` `close`. `res.write`/`res.end` after a disconnect become no-ops that return `false`, like Node.
- **Convenience, no new API:** users build an `AbortSignal` the Node way (`res.on('close', () => ac.abort())`). Document it in the README. Do not add `req.signal`.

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

- ⚠️ **Unverified: hyper HTTP/1 may not notice a client close while the service future is pending.** Phase 1 tests this first. If hyper does not drop the future, poll the connection read half for EOF in our accept loop and cancel the request. Record the result under `## Decisions`.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Disconnect signal | client RST/close → `handle()` drop guard `src/server.rs` → `onClose` TSFN `src/request.rs` → `lib/response.js` emits `close` (fill `file:line`) | Replaces `close` emitted only after `end()` | AC-1, AC-3 |
| Lazy subscription | first `close` listener → `handle.onClose` | New | AC-4 |

## Execution Phases

#### Phase 1: Detection spike and Rust signal
**Status:** NOT STARTED
**Files:** `src/server.rs`, `src/request.rs`, `test/integration/disconnect.test.mjs`
**Implementation:** red test first (AC-1 on both targets). Drop guard plus `AtomicBool`. Lazy `onClose` TSFN.
- [ ] Rust sees the disconnect and JS gets one callback. proof: `node --test test/integration/disconnect.test.mjs` — covers AC-1 (signal part), AC-5.

#### Phase 2: Node-compatible events
**Status:** NOT STARTED
**Files:** `lib/request.js`, `lib/response.js`, `test/integration/lazy.test.mjs`
**Implementation:** subscribe on first listener (`newListener` event). Node event order and flags. No-op writes after disconnect.
- [ ] Events and flags match Node on both targets, with no cost when unused. proof: `node --test test/integration/ && TARGET=express node --test test/integration/ && bench/gate.sh` — covers AC-1..AC-4, AC-6.
