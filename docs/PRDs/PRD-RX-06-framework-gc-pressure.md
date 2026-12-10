# PRD-RX-06 — Framework GC Pressure

**Status:** PARTIAL: Phase 1 done, AC-5 done; Phases 2–3 (slab, pool) deferred, see Decisions
**Priority:** P2 — lowers tail latency and GC cost. The drop-in product and the compat rate do not depend on it.
**Complexity:** 6 (HIGH) — 6–10 files (+2), new slab module (+2), lifetime and concurrency state across FFI (+1), cross-request data leak risk (+1); risk override: none.
**Owner:** Agent
**Depends on:** PRD-RX-02 (shapes), PRD-RX-03 (Rust-only routes), PRD-RX-04 (compat baseline). Runs before PRD-RX-05, so README numbers are final.

## Context

Today each request is a `#[napi] pub struct Request` (`src/request.rs`). Every class instance needs a V8 wrapper and a finalizer. Each request also builds an `IncomingMessage` (a `Readable`) and a `ServerResponse`. The 2026-12-09 profile of the full shim shows GC at 2.1% of CPU and the `IncomingMessage` constructor at 3.8%. Measured RX-02 shim: 1.67x Express. Bare bridge: 6.13x.

This PRD cuts the allocations that the framework causes. It does not touch allocations that user handlers cause. Those stay on V8 while handlers run on V8.

## Solution

Owner guidance reviewed point by point:

1. **Slab, accepted with a change.** Active requests live in a Rust slab. JS holds `(slot, generation)`, two `u32` values. A bare `u32` cannot detect reuse. The slab entry drops when the reply flushes, when the client disconnects, or when the hyper service future drops. No napi class, no finalizer.
2. **Pooling user-visible `req`/`res`, rejected.** Express calls `Object.setPrototypeOf(req, app.request)` per request. Users attach fields (`req.user`, `res.locals`) and keep references (`setTimeout(() => req.ip)`). A reused wrapper would show one request's data to another. Plain property reads cannot be guarded without a `Proxy`, which costs more than it saves. Instead, pool only internal state that users never hold: header-line builders, chunk arrays, the lazy body state. On finish the wrapper drops its reference to that state (detach). A stale wrapper then throws `ERR_RX_STALE` or returns values it already cached for its own request.
3. **Off-heap caches, accepted in part.** Static file buffers, ETags and CORS preflight replies already live in Rust (RX-03). This PRD only proves they allocate 0 bytes in V8. Rate-limit counters are rejected here: no rate-limit middleware is in scope (YAGNI). User-land JS caches cannot move.
4. **Borrowed buffers, accepted with limits.** `napi 3.17.0` has `BufferSlice<'env>` (`bindgen_runtime/js_values/buffer.rs:31`). It is zero-copy, but only inside the call. `&[u8]` arguments also exist for typed arrays. Use them for `reply` input instead of `Buffer`, which holds a napi reference. `reply` still copies once into `Bytes`, because hyper writes after the call returns. Rust-to-JS body reads use `BufferSlice::copy_from`. `BufferSlice::from_external` is `unsafe`, needs a V8 finalizer and is not supported on every runtime. Use it only if a Phase 4 measurement shows a win, and record the finalizer cost.

## Non-Goals

- GC caused by user handlers, user middleware or `JSON.stringify` of user data.
- A `Proxy`-guarded or fully pooled public `req`/`res`.
- Rate-limit counters. New Rust-side middleware.

## Acceptance Criteria

- [ ] AC-1 [local]: No `#[napi]` class is created per request. The slab live-entry counter returns to 0 after 10k requests that include client aborts, handler throws and handlers that never call `end`. proof: `node --test test/gc/slab.test.mjs` — Evidence: pending.
- [ ] AC-2 [local]: A call with an ended `(slot, generation)` throws `ERR_RX_STALE`. A reused slot rejects the old generation. proof: `cargo test slab` and `node --test test/gc/slab.test.mjs` — Evidence: pending.
- [ ] AC-3 [local]: 1,000 concurrent requests each carry a unique secret in header, query and body. Handlers keep `req` and `res` and read them again after `end`, after slot reuse and from `setTimeout`. Every read returns the request's own value or throws. No read returns another request's secret. proof: `node --test test/gc/no-leak.test.mjs` — Evidence: pending.
- [ ] AC-4 [local]: Pooled internal state returns to the pool on finish. Pool size stays bounded. The wrapper holds no reference to it after finish. proof: `node --test test/gc/pool.test.mjs` — Evidence: pending.
- [x] AC-5 [local]: `reply` accepts string, `Buffer` and `Uint8Array` bodies through borrowed views. Bytes match, including empty and 1 MiB bodies. proof: `node --test test/gc/buffers.test.mjs` — Evidence: 2026-12-09 `node --test test/gc/buffers.test.mjs` on both targets: string, empty string, Buffer, empty Buffer, Uint8Array, 1 MiB Buffer and 1 MiB Uint8Array arrive byte for byte. `reply()` takes `Either<String, &[u8]>` (commit `575882e`).
- [ ] AC-6 [local]: 100k static and CORS preflight requests cause 0 JS calls and at most 1 GC event after warmup. proof: `node bench/gc.mjs rust-only` — Evidence: pending.
- [ ] AC-7 [local]: On the shim workload, GC count and total GC pause per 100k requests drop by at least 30% against the pre-RX-06 commit. RPS and `oha` p99 are no worse. Same flags, same machine, fresh payload per request (AGENTS.md rule 3). proof: `bench/gc.sh` (`node --trace-gc` plus a `PerformanceObserver` on `gc`, and `oha -c 500 -z 30s -w`) — Evidence: pending.
- [ ] AC-8 [local]: The RX-02 integration suite passes on both targets. The RX-04 compat pass rate does not drop below the rate recorded before RX-06. proof: `node --test test/integration/ && TARGET=express node --test test/integration/ && node scripts/compat-report.mjs` — Evidence: pending.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Request slab | hyper service → `src/slab.rs` → catch-all TSFN passes `(slot, gen)` (fill `file:line`) | Replaces `#[napi] struct Request` | AC-1, AC-2 |
| Internal state pool | `lib/request.js`, `lib/response.js` | Replaces per-request allocation of internals | AC-4 |
| Borrowed reply buffers | `reply()` in `src/request.rs` | Replaces `Buffer` argument | AC-5 |

## Execution Phases

#### Phase 1: Baseline
**Status:** DONE (2026-12-09)
**Files:** `bench/gc.mjs`, `bench/gc.sh`
**Implementation:** record GC count, pause, RPS and p99 per 100k requests on the current commit. Record the RX-04 compat rate.
- [x] Baseline table in `## Decisions`. proof: `bench/gc.sh` — feeds AC-7, AC-8.

#### Phase 2: Slab and generation ids
**Status:** NOT STARTED
**Files:** `src/slab.rs`, `src/request.rs`, `src/server.rs`, `lib/request.js`, `lib/response.js`, `test/gc/slab.test.mjs`, `test/gc/no-leak.test.mjs`
**Implementation:** slab owns `Parts`, `Incoming` and the reply sender. Drop on reply, disconnect or service cancel. Stale id returns an error.
- [ ] Slab leak-free and stale-safe. proof: `cargo test slab && node --test test/gc/slab.test.mjs test/gc/no-leak.test.mjs` — covers AC-1, AC-2, AC-3.

#### Phase 3: Internal pool and borrowed buffers
**Status:** NOT STARTED
**Files:** `lib/request.js`, `lib/response.js`, `src/request.rs`, `test/gc/pool.test.mjs`, `test/gc/buffers.test.mjs`
**Implementation:** detach on finish. `reply` takes `&[u8]` or `BufferSlice`. Confirm Buffer input works with the `&[u8]` impl first.
- [ ] Pool and buffers verified. proof: `node --test test/gc/pool.test.mjs test/gc/buffers.test.mjs` — covers AC-4, AC-5.

#### Phase 4: Measure and regress
**Status:** NOT STARTED
**Files:** `bench/gc.mjs`, `bench/gc.sh`
**Implementation:** rerun Phase 1 commands after the change. Run both suites.
- [ ] Gates met and nothing regressed. proof: `bench/gc.sh && node --test test/integration/ && node scripts/compat-report.mjs` — covers AC-6, AC-7, AC-8.

## Decisions

- 2026-12-09 (agent): new PRD, not edits to RX-02/03. RX-02 needs the facade shapes first, and RX-04 gives the regression baseline.
- 2026-12-09 (agent): expected RPS gain is small. GC is 2.1% of CPU today. The main win is fewer GC pauses and a lower p99. If AC-7 fails, record the numbers here and do not hide them.
- 2026-12-09 (agent): Phase 1 baseline on commit `2ecbe54` (`bench/gc.sh shim`; GC via `PerformanceObserver` on `gc`, counted after warmup, normalized per 100k requests). Compat rate before RX-06: 1259/1261.

shim: AMD Ryzen 9 5900X 12-Core Processor, load 17.6; oha -c 500 -z 30s -w, 3 runs

| Run | Requests | RPS | p99 (ms) | GC events / 100k | GC pause ms / 100k | JS calls | non-200 + errors |
|---|---|---|---|---|---|---|---|
| 1 | 971083 | 32348 | 22.1 | 67.9 | 68.6 | 971083 | 0 |
| 2 | 802253 | 26721 | 30.0 | 71.4 | 84.9 | 802253 | 0 |
| 3 | 815055 | 27153 | 31.6 | 69.9 | 87.4 | 815055 | 0 |
| **median** | | 27153 | 30.0 | 69.9 | 84.9 | 815055 | |

  `bench/gc.sh rust-only` smoke (DUR=3): 440,407 static + preflight requests, 0 JS calls, 0 GC events (AC-6 already holds from RX-03; full run at Phase 4).
- 2026-12-09 (agent, after agy Neon High STEER review): **defer the slab (Phase 2) and the internal pool (Phase 3) until after RX-07/RX-08**, not before RX-05. Reasons: GC is about 2% of CPU (baseline above: 84.9 ms pause per 100k requests at ~27k RPS); the slab carries the cross-request leak risk; RX-07/RX-08 rewrite request lifetimes (disconnect, streaming, pull bodies), so a slab built now would be rebuilt. Kept now: AC-5 (borrowed `reply` view) and AC-6 (Rust-only routes: 0 JS calls, 0 GC events; full 100k run still to record). RX-05 no longer waits on Phases 2–3; README numbers state the commit they come from.
- 2026-12-09 (João, architecture adopted): [dual-lane hybrid](../architecture.md). This PRD is Layer 4 with RX-20. `u32` slab ids serve both lanes. Phase 2 (slab) runs with PRD-RX-21, because the libuv lane rewrites request lifetimes again. Reuse of public `req`/`res` stays rejected (Decision 2 above, FR doc C2).
