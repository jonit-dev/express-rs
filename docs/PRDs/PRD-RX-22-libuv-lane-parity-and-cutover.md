# PRD-RX-22 — libuv Lane: Behavior Parity and Cutover

**Status:** NOT STARTED
**Priority:** P1 — the RX-21 speed reaches users only when the libuv lane is the plain-HTTP default (AC-6). Until every behavior the Tokio lane proved also holds here, it stays off.
**Complexity:** 6 (MEDIUM) — 6–10 files (+2), connection lifecycle state on the V8 thread (+2), behavior parity across two lanes (+2 judged); risk override: none.
**Owner:** Agent
**Depends on:** PRD-RX-21 (core lane), PRD-RX-23 (Tier 2 offload, so native middleware works on the lane), PRD-RX-09 (shutdown semantics to match).

## Context

Architecture: [architecture.md](../architecture.md), Layer 2. The Tokio lane passed these behaviors through RX-07 (disconnect), RX-08 (streaming, backpressure, SSE), RX-09 (shutdown, timeouts) and RX-11 (panic isolation, trust proxy). The libuv lane must pass the same tests before it becomes the default for plain HTTP/1.1. On libuv some of this is simpler: a read of EOF is a disconnect, and the write queue size (`uv_stream_get_write_queue_size`) is the backpressure signal.

## Solution

- **Disconnect:** EOF or a read error on the `uv_tcp_t` emits `close` on the open `res` and sets `req.aborted` (RX-07 event order).
- **Streaming and backpressure:** `res.write()` returns `false` above the write queue high-water mark. `drain` fires when the queue empties. `req` pauses with `uv_read_stop` and resumes with `uv_read_start`.
- **Shutdown and timeouts:** `server.close()` stops the listener, drains, then emits `close`. `closeAllConnections()` closes every handle. `keepAliveTimeout`, `headersTimeout` and `requestTimeout` run on `uv_timer_t` through the hyper `Timer`.
- **Cutover:** plain HTTP/1.1 listeners use the libuv lane by default. TLS and HTTP/2 stay on Tokio. Delete the RX-21 test-only switch. The integration suite keeps running on both lanes, because TLS connections still use the Tokio lane.

## Non-Goals

- New behavior. Every AC here is a test that already passes on the Tokio lane.

## Acceptance Criteria

- [ ] AC-1 [local]: Disconnect tests pass on the libuv lane. proof: `LANE=uv node --test test/integration/disconnect.test.mjs test/integration/disconnect-edges.test.mjs` — Evidence: pending.
- [ ] AC-2 [local]: Streaming, backpressure and SSE tests pass on the libuv lane, with the same RSS bounds. proof: `LANE=uv node --test test/integration/streaming.test.mjs test/integration/backpressure.test.mjs` — Evidence: pending.
- [ ] AC-3 [local]: Shutdown and timeout tests pass on the libuv lane. proof: `LANE=uv node --test test/integration/shutdown.test.mjs test/integration/timeouts.test.mjs` — Evidence: pending.
- [ ] AC-4 [local]: Panic, hardening and trust-proxy tests pass on the libuv lane. proof: `LANE=uv node --test test/integration/panic.test.mjs test/integration/hardening.test.mjs` — Evidence: pending.
- [ ] AC-5 [local]: The vendored Express suite passes 1259/1261 on the libuv lane. proof: `LANE=uv node scripts/compat-report.mjs` — Evidence: pending.
- [ ] AC-6 [local]: After cutover, a plain `app.listen(port)` serves on the libuv lane with no option, and the test-only switch is gone from the code. proof: `node --test test/integration/lane.test.mjs && ! grep -rn 'laneSwitch' lib src` — Evidence: pending.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Default plain-HTTP lane | `app.listen(port)` → libuv lane | Replaces the Tokio lane for plain HTTP/1.1; Tokio keeps TLS and h2 | AC-6 |

## Execution Phases

#### Phase 1: Lifecycle parity
**Status:** NOT STARTED
**Files:** `src/uv/conn.rs`, `src/uv/stream.rs`, `lib/request.js`, `lib/response.js`
**Implementation:** run the whole integration suite with `LANE=uv`, fix in this order: disconnect, streaming, shutdown, timeouts, panic.
- [ ] Integration suite green on the libuv lane. proof: `LANE=uv node --test test/integration/` — covers AC-1..AC-4.

#### Phase 2: Compat and cutover
**Status:** NOT STARTED
**Files:** `lib/express.js`, `src/server.rs`, `test/integration/lane.test.mjs`
- [ ] Compat holds on the lane and the lane is the default. proof: `LANE=uv node scripts/compat-report.mjs && node --test test/integration/lane.test.mjs` — covers AC-5, AC-6.
