# PRD-RX-23 — Offload Pool with Batched Return (Layer 3)

**Status:** NOT STARTED
**Priority:** P1 — without it, native middleware (compression, static reads, body buffering) cannot run on the libuv lane, and RX-22 cannot cut over (AC-1, AC-2 open). It is also where we beat fulmine: CPU-heavy rows are a wash for µWS.
**Complexity:** 6 (MEDIUM) — 1–5 files (+1), new queue module (+2), cross-thread state between Tokio and the V8 thread (+2), new pinned crate for the queue (+1); risk override: none.
**Owner:** Agent
**Depends on:** PRD-RX-21 (libuv lane core), PRD-RX-15 (Tier 2 classification at `listen()`).

## Context

Architecture: [architecture.md](../architecture.md), Layer 3. Today RX-03 native middleware runs inside the Tokio lane's hyper service. On the libuv lane the socket lives on the V8 thread, so CPU-heavy work must move to Tokio and come back. fulmine's own docs call compression, large `JSON.parse` bodies and TLS "a wash" against Express, because µWS runs them on its one thread. Its `compression()` row is 1.2x Express.

The Tokio lane (TLS, HTTP/2) also pays one TSFN call per JS-handled request today. The same batched return removes that per-request cost there.

## Solution

- **Offload:** Tier 2 work goes to the Tokio pool (`cores - 1` threads): gzip/brotli of the response, static file reads, body buffering with size and depth limits, multipart streaming (RX-19).
- **Batched return:** a finished task pushes `(slab id, result)` into one lock-free MPSC queue and calls `uv_async_send`. libuv merges several sends into one callback. That callback drains the whole queue in one JS entry. Under light load a batch holds one item, so nothing waits for a batch to fill.
- **Tokio lane:** JS dispatch uses the same queue and wake, so it replaces one TSFN call per request.
- Pick the queue crate by A/B (`crossbeam-queue` vs a `Mutex<Vec>` swap). Pin it exactly (AGENTS.md).

## Non-Goals

- Parsing JSON into JS objects in Rust (architecture doc: V8's `JSON.parse` is faster than building objects through napi).
- New native middleware. This PRD moves existing RX-03 work onto the pool.

## Acceptance Criteria

- [ ] AC-1 [local]: RX-03 native tests (static, body, CORS, compression, composition, order) pass on the libuv lane. proof: `LANE=uv node --test test/native/` — Evidence: pending.
- [ ] AC-2 [local]: While a 2 MiB response is brotli-compressed, a hello request on the same server keeps p99 under 2x its idle p99 (the V8 thread is not blocked). proof: `node --test test/native/offload.test.mjs` — Evidence: pending.
- [ ] AC-3 [local]: The `api` workload (CORS + compression + JSON) is ≥1.5x `fulmine.js` in the same run, one process each. proof: `npm run bench -- api` — Evidence: pending.
- [ ] AC-4 [local]: On the Tokio lane, JS dispatch under 100 connections makes fewer JS entries than requests (batches > 1), and the hello RPS on that lane does not drop. proof: `node --test test/integration/batch.test.mjs && bench/gate.sh` — Evidence: pending.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Tier 2 offload | Compiled Tier 2 route on the libuv lane → Tokio task → queue → `uv_async` drain | New on the libuv lane; reuses RX-03 Rust code | AC-1, AC-2 |
| Batched JS dispatch | Tokio lane request → queue → one JS entry per batch | Replaces one TSFN call per request | AC-4 |

## Execution Phases

#### Phase 1: Queue and wake
**Status:** NOT STARTED
**Files:** `src/uv/async_queue.rs`, `src/server.rs`, `lib/express.js`, `test/integration/batch.test.mjs`
- [ ] Batches form under load on the Tokio lane with no RPS drop. proof: `node --test test/integration/batch.test.mjs && bench/gate.sh` — covers AC-4.

#### Phase 2: Offload native middleware from the libuv lane
**Status:** NOT STARTED
**Files:** `src/native/mod.rs`, `src/native/compress.rs`, `src/native/static_files.rs`, `src/native/body.rs`, `test/native/offload.test.mjs`
- [ ] Native tests pass on the libuv lane and the V8 thread stays free. proof: `LANE=uv node --test test/native/` — covers AC-1, AC-2.
- [ ] Heavy-work row beats fulmine. proof: `npm run bench -- api` — covers AC-3.
