# PRD-RX-23 — Offload Pool with Batched Return (Layer 3)

**Status:** IN PROGRESS — Phase 1 done 2026-12-10 (branch rx23-offload)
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
- [x] AC-4 [local]: On the Tokio lane, JS dispatch under 100 connections makes fewer JS entries than requests (batches > 1), and the hello RPS on that lane does not drop. proof: `node --test test/integration/batch.test.mjs && bench/gate.sh` — Evidence: 2026-12-10. `batch.test.mjs`: 2 pass (4,000 requests over 100 keep-alive connections make fewer `jsEntryCount()` entries than `jsDispatchCount()` requests; a lone request on one connection is exactly one entry, so nothing waits for a batch to fill). Red before: `jsEntryCount` did not exist. `bench/gate.sh` (500 connections, 30 s, 3 runs): express-rs 134,115 / 136,359 / 138,776 RPS, 0 non-2xx, 0 socket errors, 6.70x express, AC-4/5/6 PASS. No RPS drop, measured by interleaved A/B (below): pinned to one core hello +26% and json-post +14%, unpinned hello +42%, json-post +19%, api +19%.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Tier 2 offload | Compiled Tier 2 route on the libuv lane → Tokio task → queue → `uv_async` drain | New on the libuv lane; reuses RX-03 Rust code | AC-1, AC-2 |
| Batched JS dispatch | Tokio lane request → queue → one JS entry per batch | Replaces one TSFN call per request | AC-4 |

## Execution Phases

#### Phase 1: Queue and wake
**Status:** DONE 2026-12-10
**Files:** `src/async_queue.rs` (not `src/uv/`: that module is unix-only, the Tokio lane builds everywhere), `src/server.rs`, `lib/express.js`, `lib/bridge.js`, `test/integration/batch.test.mjs`, `bench/ab.sh`
- [x] Batches form under load on the Tokio lane with no RPS drop. proof: `node --test test/integration/batch.test.mjs && bench/gate.sh` — covers AC-4.

#### Phase 2: Offload native middleware from the libuv lane
**Status:** NOT STARTED
**Files:** `src/native/mod.rs`, `src/native/compress.rs`, `src/native/static_files.rs`, `src/native/body.rs`, `test/native/offload.test.mjs`
- [ ] Native tests pass on the libuv lane and the V8 thread stays free. proof: `LANE=uv node --test test/native/` — covers AC-1, AC-2.
- [ ] Heavy-work row beats fulmine. proof: `npm run bench -- api` — covers AC-3.

## Decisions

- 2026-12-10 (agent, Phase 1): **Queue and wake.** `Handler` (server.rs) owns a `ThreadsafeFunction` and an `AsyncQueue<Request>` (`src/async_queue.rs`). A finished hyper request is pushed; only a push into an empty queue calls the TSFN (one call, carrying the queue handle). The TSFN argument converts on the V8 thread by draining the whole queue into one JS array, so one JS entry serves every request queued since the last entry. A burst costs one wake, a lone request costs one wake and one entry: nothing waits. `jsEntryCount()` counts the entries (new test probe next to `jsDispatchCount()`).
- 2026-12-10 (agent, Phase 1): **TSFN, not `uv_async_send`, for the Tokio lane.** The PRD allows both. The Tokio lane has no libuv handle, and `src/uv` is unix-only; the TSFN keeps ref/unref (`server.ref()`), shutdown and Windows as they are. The coalescing is the queue's emptiness, so the TSFN is called once per batch instead of once per request. The uv lane's own wake path is the existing `WakeQueue` (Mutex<Vec> plus `uv_async_send`, coalesced by libuv); Phase 2 reuses it.
- 2026-12-10 (agent, Phase 1): **Queue by A/B: `Mutex<Vec>` over `crossbeam-queue` 0.3.14 `SegQueue`.** Interleaved, pinned to one core (server on cpu 0, oha on cpus 16-23, 9 rounds x 4 s, order rotated, load 5-6, smoke), same-binary otherwise:

  | Row | base (TSFN per request) | `Mutex<Vec>` | `SegQueue` + pending flag |
  |---|---|---|---|
  | hello, median req/s | 20,561 | 25,176 (1.22x paired) | 25,914 (1.38x paired) |
  | json-post, median req/s | 15,886 | 17,413 (1.10x) | 17,038 (1.15x) |

  `SegQueue` won hello by 3% in medians (its 4 fast-mode rounds at about 49k are the bimodal one-core scheduling the RX-21 PRD recorded) and lost json-post by 2%: no difference beyond noise, so the queue with no new dependency stays (nothing to pin). KEEP.
- 2026-12-10 (agent, Phase 1): **Microtask drain once per batch.** Node's TSFN dispatch opens a callback scope per item, so `process.nextTick` and promise continuations of request 1 used to run before request 2 started. Now they run after the whole batch's synchronous work. Throughput is the same or better. An async handler's first continuation can wait up to one batch of synchronous handler work (about 25 us per request). `runBatch` (lib/express.js) wraps each request in try/catch so a throw before the app's own try/catch cannot strand the rest of the batch; the error is rethrown on the next tick, as an uncaught exception, as before.
- 2026-12-10 (agent, Phase 1): **Closing.** If the wake call fails (the TSFN is closing), the queue is dropped: the request that saw the failure answers 503, the others in it answer 500 (their reply channel closed). This only happens at process teardown; accepted requests still reach JS during `server.close()`.
- 2026-12-10 (agent, Phase 1): **JS surface.** `RustServer.setFallback`/`addRoute` now take a function of `Request[]` (type is in `index.d.ts`). `lib/bridge.js`, `composition.test.mjs` and `streaming.test.mjs` that call them directly were adapted. The uv lane's `UvServer.setFallback` still takes one request.
- 2026-12-10 (agent, Phase 1): **Interleaved A/B method.** `bench/ab.sh` runs `label=snapshot@lane` targets, one fresh server per run, rotates the target order per round, waits for the previous server and its port to be gone, prints medians and the median of same-round ratios. A first version printed each result before it stopped its server, so the next server started while the old one still held the port and some rounds measured the wrong process; fixed (the numbers above and below are from the fixed script).

**A/B before and after, Phase 1** (Tokio lane, `bench/ab.sh`, snapshot of base `9004ee1` vs this branch, 7 rounds x 4 s, `oha -c 100`, Ryzen 9 5900X, Node 24.22.1, release `.node`, load 5-9/24 shared machine: smoke). Median req/s, paired ratio in brackets:

| Row | 1 core base -> now | unpinned base -> now |
|---|---|---|
| hello | 20,239 -> 25,615 (1.26x) | 47,205 -> 66,701 (1.42x) |
| json-post | 14,948 -> 16,358 (1.14x) | 31,033 -> 37,598 (1.19x) |
| api (CORS + gzip + JSON) | 10,942 -> 11,666 (1.07x) | 26,603 -> 32,473 (1.19x) |
| static (no JS: control) | 11,531 -> 11,224 (0.96x, a 9-round re-run gives 1.01x) | 63,126 -> 61,663 (1.03x) |

`bench/workloads.sh` (3 runs x 5 s, load 8, the hard-gate row): json-post@1c Tokio lane 16,765 vs express 16,881 = 0.99x (0.95x in RX-21); hello unpinned 2.57x express.
