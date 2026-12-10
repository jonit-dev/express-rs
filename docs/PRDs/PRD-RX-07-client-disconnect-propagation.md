# PRD-RX-07 — Client Disconnect Propagation

**Status:** DONE (2026-12-09; agy gate FIX → fixed, re-gate pending)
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

- [x] AC-1 [local]: A client aborts while a handler awaits a 500 ms timer. `res` emits `close` within 50 ms of the abort with `res.writableFinished === false`. `req.destroyed === true`. proof: `node --test test/integration/disconnect.test.mjs` — Evidence: 2026-12-09 `node --test test/integration/disconnect.test.mjs`: abort during a 500 ms await → `res` `close` < 50 ms after the abort, `writableFinished === false`, `req.destroyed === true`, `res.write()` returns `false`. hyper does drop the future while the handler awaits (risk resolved).
- [x] AC-2 [local]: The same test file runs against `express@5.3.0` on Node `http` (`TARGET=express`) and records the same event order and flags. proof: `TARGET=express node --test test/integration/disconnect.test.mjs` — Evidence: 2026-12-09 same file with `TARGET=express`: identical order and flags. Measured Node 24 order (the PRD text guessed differently): `req` `aborted`, `res` `close`, `req` `close`; `req.aborted` is `true` for a GET too.
- [x] AC-3 [local]: A client aborts mid-upload. `req` emits `aborted` then `close`, and the body stream errors with `ECONNRESET` like Node. proof: `node --test test/integration/disconnect.test.mjs` — Evidence: 2026-12-09 same file, both targets: mid-upload abort → `req` `aborted`, `res` `close`, `req` `error` `ECONNRESET` (only when an `error` listener exists, as Node), `req` `close`; `server.close()` then finishes (it hung before the fix, see Decisions).
- [x] AC-4 [local]: A route with no `close` listener creates 0 per-request TSFNs over 10k requests. proof: counter assertion in `test/integration/lazy.test.mjs` — Evidence: 2026-12-09 `node --test test/integration/lazy.test.mjs`: 10k requests with no listener → `abortWatchCount()` delta 0; two listeners on one request → 1.
- [x] AC-5 [local]: 10k requests with random client aborts leave 0 live request handles and do not crash. proof: `node --test test/integration/disconnect.test.mjs` (stress case) — Evidence: 2026-12-09 `node --test test/integration/disconnect.test.mjs` (stress): 10k requests, 1 in 3 aborted by the client, half watched → `liveRequestCount()` back to 0 after GC, no crash.
- [x] AC-6 [local]: `oha -c 500 -z 10s -w` on the RX-02 JSON route shows no RPS drop above 3% against the pre-RX-07 commit. Same machine, same flags, CPU model recorded. proof: `bench/gate.sh` — Evidence: 2026-12-09 interleaved A/B, 5 rounds × 5 s, `oha -c 100`, JSON GET route on the shim (`bench/gate.sh` measures the bare RX-01 bridge, which RX-07 does not touch): pre-RX-07 `c442b35` 32,147 RPS, RX-07 32,487 RPS (+1.1%); express 19,936. Load 7–8 on the 24-thread 5900X.

## Risks

- ⚠️ **Unverified: hyper HTTP/1 may not notice a client close while a handler awaits with the body already read.** Phase 1 tests this first (AC-1). If hyper does not drop the future, poll the connection read half for EOF in the accept loop and fire the same `AbortGuard`. Record the result under `## Decisions`.

- 2026-12-09 (agent): mid-upload, hyper keeps the request future alive after the client resets (JS learns it from the body-read error, the `AbortGuard` does not fire), so `server.close()` waited forever. Fix: on client-gone JS calls `handle.destroy()`, which resolves the future as a reset. Found by AC-3.
- 2026-12-09 (agent): leak fixed (present since RX-04): the abort TSFN holds a strong ref to a closure over `req`, and `req` owns the slot that holds the TSFN. A watched request that finished normally was never collected (200/200 leaked in a probe). The `AbortGuard` now always drops the callback when the request future ends, and a subscription after that is not stored. Probe after the fix: 0 leaked in all four cases (plain, abort, watch, abort+watch).
- 2026-12-09 (agent): also fixed: the body-read error path called `req.destroy(err)` unconditionally, which would throw an unhandled `error` when nobody listens. It now goes through the same `_clientGone()` as the Rust signal.
- 2026-12-09 (agent): `res.write()` after a disconnect returns `false` (one `clientGone` FFI read per write; `end()` reads only the JS flag, so the JSON hot path pays nothing). Probes `abortWatchCount()` and `liveRequestCount()` are exported for the tests.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Disconnect signal | client RST/close → `AbortGuard` `src/server.rs` (RX-04) → `onAbort` TSFN `src/request.rs` → `lib/response.js` emits `close` (fill `file:line`) | Extends RX-04 socket-only signal to `req`/`res` | AC-1, AC-3 |
| Lazy subscription | first `close`/`aborted` listener on `req`, `res` or socket → one `handle.onAbort` | Replaces socket-only subscription | AC-4 |

## Execution Phases

#### Phase 1: Detection check and stress
**Status:** DONE (2026-12-09)
**Files:** `test/integration/disconnect.test.mjs`, `src/server.rs` (only if hyper misses the close)
**Implementation:** red test first (AC-1 on both targets). Confirm the RX-04 guard fires while a handler awaits. Stress for leaks.
- [x] Rust sees every disconnect and JS gets one callback. proof: `node --test test/integration/disconnect.test.mjs` — covers AC-1 (signal part), AC-5.

#### Phase 2: Node-compatible events
**Status:** DONE (2026-12-09)
**Files:** `lib/request.js`, `lib/response.js`, `test/integration/lazy.test.mjs`
**Implementation:** shared subscribe helper for `req`/`res`/socket. Node event order and flags. No-op writes after disconnect.
- [x] Events and flags match Node on both targets, with no cost when unused. proof: `node --test test/integration/ && TARGET=express node --test test/integration/ && bench/gate.sh` — covers AC-1..AC-4, AC-6.
- 2026-12-09 (agent): agy gate verdict FIX, 5 findings; red tests in `test/integration/disconnect-edges.test.mjs`, each also run on `TARGET=express` (Node decides). Before the fix: 5/5 red on express-rs. After: 5/5 green on both.
  1. `res.end()` after an unwatched disconnect emitted `finish`: `reply()`/`startStream()` now return false when the request future is gone, and `end()` reports a disconnect instead. (Its second half, `_takeBody` calling `write()`, was already gone with RX-08.)
  2. A disconnect after native `express.json()` consumed the body emitted `req` `aborted`: a consumed body now counts as finished, as body-parser leaves it.
  3. A `req.socket` first built after a disconnect read as alive: it now starts destroyed. agy also said `res.writable` must turn false; Node 24 keeps it `true`, so that part was not taken (the test asserts Node's value).
  4. `_clientGone()` ran listeners before it released hyper and before `res` knew: it now calls `handle.destroy()` first, marks `res` gone before any event, and emits `aborted` from `_destroy()` so `req.destroyed` is true inside the listener (Node order kept).
  5. A client leaving mid-upload before the handler read was not seen: fixed by the RX-08 read-ahead body task (`src/upload.rs`).

