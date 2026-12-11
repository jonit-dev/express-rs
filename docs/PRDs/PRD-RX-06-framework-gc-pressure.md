# PRD-RX-06 — Framework GC Pressure

**Status:** DONE (2026-12-10): slab and pool measured no-go (AC-1, AC-2, AC-4 closed as no-go, AC-7 not met as written); no allocation code ships; see Decisions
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

- [ ] AC-1 [local]: No `#[napi]` class is created per request. The slab live-entry counter returns to 0 after 10k requests that include client aborts, handler throws and handlers that never call `end`. proof: `node --test test/gc/slab.test.mjs` — Evidence: NO-GO, not built (2026-12-10). The slab cannot keep `req.headers` readable after the reply without a finalizer or a retention window; see Decisions. The napi class per request stays. The leak half is covered by AC-3.
- [ ] AC-2 [local]: A call with an ended `(slot, generation)` throws `ERR_RX_STALE`. A reused slot rejects the old generation. proof: `cargo test slab` and `node --test test/gc/slab.test.mjs` — Evidence: NO-GO, not built (2026-12-10); see AC-1.
- [x] AC-3 [local]: 1,000 concurrent requests each carry a unique secret in header, query and body. Handlers keep `req` and `res` and read them again after `end`, after slot reuse and from `setTimeout`. Every read returns the request's own value or throws. No read returns another request's secret. proof: `node --test test/gc/no-leak.test.mjs` — Evidence: 2026-12-10 `node --test test/gc/no-leak.test.mjs` and `TARGET=express node --test test/gc/no-leak.test.mjs`: 1 of 1 pass on both. 1,000 concurrent POSTs; every handler keeps `req`/`res`. At `finish` it reads `req.headers['x-secret']` (first read of that header, so it crosses the FFI after `end`), `req.url`, `req.body` and `res.locals`/`res.getHeader`. 20 ms later, after other requests ran, it reads `req.get('x-late')` (also a first read), `req.rawHeaders`, `req.query` and the same `res` state. Every read returns the request's own secret, `rawHeaders` holds exactly one secret, nothing throws. A guard for the current design (no slot reuse exists); it stays as the regression test for any future pooling or slab.
- [ ] AC-4 [local]: Pooled internal state returns to the pool on finish. Pool size stays bounded. The wrapper holds no reference to it after finish. proof: `node --test test/gc/pool.test.mjs` — Evidence: NO-GO, not built (2026-12-10). The ceiling experiment shows no allocation cut can pay 3%; see Decisions.
- [x] AC-5 [local]: `reply` accepts string, `Buffer` and `Uint8Array` bodies through borrowed views. Bytes match, including empty and 1 MiB bodies. proof: `node --test test/gc/buffers.test.mjs` — Evidence: 2026-12-09 `node --test test/gc/buffers.test.mjs` on both targets: string, empty string, Buffer, empty Buffer, Uint8Array, 1 MiB Buffer and 1 MiB Uint8Array arrive byte for byte. `reply()` takes `Either<String, &[u8]>` (commit `575882e`).
- [x] AC-6 [local]: 100k static and CORS preflight requests cause 0 JS calls and at most 1 GC event after warmup. proof: `bench/gc.sh rust-only` (the script is `bench/gc.sh`; `bench/gc.mjs` does not exist) — Evidence: 2026-12-10, build `55dc7d7` (current `main`; this PRD ships no source change), `RUNS=3 DUR=10 bench/gc.sh rust-only` (static `GET /app.css` at `-c 500`, then 100k CORS preflights per run), Ryzen 9 5900X, load 99.7: 898,581 / 1,459,326 / 802,291 requests per run (preflights included), 0 JS calls, 0.0 GC events, 0 non-200 and no errors in each run, RSS 83 MiB. An earlier run on `65c346f` at load 24 gave the same: 2.8M / 2.4M / 2.8M requests, 0 JS calls, 0 GC events.
- [ ] AC-7 [local]: On the shim workload, GC count and total GC pause per 100k requests drop by at least 30% against the pre-RX-06 commit. RPS and `oha` p99 are no worse. Same flags, same machine, fresh payload per request (AGENTS.md rule 3). proof: `bench/gc.sh` (`node --trace-gc` plus a `PerformanceObserver` on `gc`, and `oha -c 500 -z 30s -w`) — Evidence: NOT MET as written, 2026-12-10. Pre-RX-06 baseline `2ecbe54` (Decisions, 2026-12-09): 69.9 GC events and 84.9 ms pause per 100k, 27.2k RPS, p99 30.0 ms. Now, build `65c346f` (after the RX-23 and rss-fix work, before any change of this PRD), `bench/gc.sh shim` 4 interleaved runs of 15 s at `-c 500`, load 29 to 31: 50.8 events (-27%), 33.4 ms pause (-61%) per 100k, 37.1k RPS, p99 25.3 ms, 0 non-200. The pause target is met and the count is 3 points short. The cut comes from the earlier fix, not from slab or pool code: none ships, because the ceiling experiment below shows no allocation cut pays 3%. RPS and p99 are no worse. The numbers sit in different load conditions: treat the 27% as the count (load-insensitive) and the pause as indicative.
- [x] AC-8 [local]: The RX-02 integration suite passes on both targets. The RX-04 compat pass rate does not drop below the rate recorded before RX-06. proof: `node --test test/integration/ && TARGET=express node --test test/integration/ && node scripts/compat-report.mjs` — Evidence: 2026-12-10 on `55dc7d7` plus this PRD's files (no source change). `npm run check`: Biome, rustfmt, clippy `-D warnings` and cargo tests pass. The node suites at the default concurrency failed 2 to 4 timing tests per run at machine load 42 to 91 (`close()` under 5 ms, SSE 20 ms, ReDoS timing, limiter), a different set each run, and each passed in isolation. With `--test-concurrency=2` at load 70: Tokio lane `node --test test/bridge.test.mjs 'test/integration/*.test.mjs' 'test/native/*.test.mjs' 'test/gc/*.test.mjs'` 260 pass, 0 fail, 8 skipped; `npm run test:uv` 62 pass, 0 fail; `TARGET=express` the same globs 161 pass, 0 fail, 103 skipped. Compat: `node scripts/compat-report.mjs` on a copy of the `55dc7d7` build outside `.claude/` 1259/1261 (99.8%), the 2026-12-09 rate, the 2 failures are the known `req.ip` remote-address cases. (Inside a worktree path the `send` dotfile rule turns `res.download` of absolute paths into 404, so run it from a plain path.)

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Request slab | not built (no-go, Decisions 2026-12-10) | `#[napi] struct Request` stays | AC-1, AC-2 closed as no-go |
| Internal state pool | not built (no-go, Decisions 2026-12-10) | Internals stay lazy per request | AC-4 closed as no-go |
| Borrowed reply buffers | `reply()` in `src/request.rs` | Replaces `Buffer` argument | AC-5 |

## Execution Phases

#### Phase 1: Baseline
**Status:** DONE (2026-12-09)
**Files:** `bench/gc-app.mjs`, `bench/gc.sh`
**Implementation:** record GC count, pause, RPS and p99 per 100k requests on the current commit. Record the RX-04 compat rate.
- [x] Baseline table in `## Decisions`. proof: `bench/gc.sh` — feeds AC-7, AC-8.

#### Phase 2: Slab and generation ids
**Status:** NO-GO (measured, 2026-12-10)
**Files:** `src/slab.rs`, `src/request.rs`, `src/server.rs`, `lib/request.js`, `lib/response.js`, `test/gc/slab.test.mjs`, `test/gc/no-leak.test.mjs`
**Implementation:** slab owns `Parts`, `Incoming` and the reply sender. Drop on reply, disconnect or service cancel. Stale id returns an error.
- [x] Replaced by the no-go record and by `test/gc/no-leak.test.mjs` (AC-3). proof: `node --test test/gc/no-leak.test.mjs`.

#### Phase 3: Internal pool and borrowed buffers
**Status:** DONE for borrowed buffers (AC-5); pool NO-GO (measured, 2026-12-10)
**Files:** `lib/request.js`, `lib/response.js`, `src/request.rs`, `test/gc/pool.test.mjs`, `test/gc/buffers.test.mjs`
**Implementation:** detach on finish. `reply` takes `&[u8]` or `BufferSlice`. Confirm Buffer input works with the `&[u8]` impl first.
- [x] Buffers verified; pool not built. proof: `node --test test/gc/buffers.test.mjs` — covers AC-5.

#### Phase 4: Measure and regress
**Status:** DONE (2026-12-10)
**Files:** `bench/gc-app.mjs`, `bench/gc.sh`, `bench/gc-instr.sh`
**Implementation:** rerun Phase 1 commands after the change. Run both suites.
- [x] AC-6 and AC-8 met, AC-7 not met as written (recorded). proof: `bench/gc.sh && node --test test/integration/ && node scripts/compat-report.mjs` — covers AC-6, AC-7, AC-8.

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
- 2026-12-10 (agent, Phases 2-4, rebased on `65c346f` = RX-23 single flight + `RequestParts`): **Slab (Phase 2): no-go.** Measured first, then decided. All numbers: AMD Ryzen 9 5900X, release builds, Node 24.22, the machine shared with other agents (load 8 to 48, so absolute RPS is low and noisy; paired runs and instruction counts are used).
  1. *V8-thread profile* (`perf record -e cpu-clock -F 1999` on the main thread, 10 s of `oha -c 100`, symbolized build, flat profile; `-g` is refused by `perf_event_paranoid=2`). The addon is 13.1% of the thread. Inside it, napi-rs 3.17 native-borrow bookkeeping (`register_native_borrow_with_value`, `take_release_work`, scope open and close) is 4.7%: every `&self` method call on a `#[napi]` class registers a borrow (`napi-derive-backend` `receiver_unwrap`). Class reference and release code is another 1.7%, and Node's `napi_unwrap`, type-tag check and weak callbacks about 1.5%. GC proper is 1.5%. The wrapper and finalizer are a minor part of the cost. The per-call borrow registration is the major part.
  2. *Why a slab does not fit.* A slab frees its entry when the reply goes out. Express keeps `req.headers`, `req.get()` and `req.ip` readable as long as user code holds `req` (`res.on('finish', () => log(req.headers[...]))`, `setTimeout(() => req.ip)`). Three ways to keep them readable all fail. (a) Eager header copy at reply: breaks Rule 2 (zero header FFI for routes that never read headers). (b) `FinalizationRegistry` as the lifetime anchor: V8 clears registry targets only in major GC, so young `req` objects survive scavenges and the RX-23 RSS growth returns. (c) A bounded ring of retired heads with `ERR_RX_STALE` after eviction: reads of `req.headers` made after a few thousand newer requests throw, which Express never does, and the owner's order says not to weaken AC-3. The napi class is the one mechanism that ties the head's lifetime to JS reachability without a registry, so it stays.
  3. *Pool (Phase 3): no-go.* Ceiling experiment, same build, `--max-semi-space-size=128 --min-semi-space-size=128` against default, 5 interleaved rounds of 15 s, `bench/gc.sh shim`, load 8 to 23: GC events per 100k fall from 112-117 to 27.5-28.3 (-75%) and pause from 160-203 to 98-116 ms (-35 to -40%). Paired RPS ratio (big/default): 1.19, 1.00, 1.26, 1.00, 1.015, median 1.015 (the 1.19 and 1.26 rounds ran the default build first at falling load); median p99 64.1 vs 62.4 ms; RSS +220 MiB. Removing most GC work does not reach 3% RPS, so a pool of internals cannot. Allocation profile (inspector sampling heap profiler with collected objects, 30,000 requests, hello route): about 9.8 KB per request in the JS heap. Our own `lib/` objects and strings are about a quarter of it (`IncomingMessage` 256 B, `ServerResponse` 218 B, header lines 584 B, `setHeader` 300 B). The rest is `router`, Express and the handler. Those internals are already lazy (RX-20), and a JS pool of small young objects costs more than V8's bump allocation.
  4. *Tried instead, not kept: free functions for the per-request calls.* The profile shows the 4.7% is per `&self` call, so a prototype turned `method`, `url`, `header`, `take_body`, `body_empty`, `client_gone` and `reply` into free `#[napi]` functions that take `ClassInstance<Request>` (it unwraps the handle and checks the class, with no borrow registration). The class, finalizer and lifetime stay, so AC-3 and Rule 2 hold. Measured on `65c346f` (hello route, V8 thread): instructions per request 88.9k to 86.1k (-3.2%, `bench/gc-instr.sh`, 6 interleaved rounds, 100k requests each); `bench/gc.sh shim` 4 interleaved rounds of 15 s at `-c 500`, load 29 to 31: RPS paired median 1.077 (4 of 4 rounds above 1), V8-thread CPU per request paired median 0.947 (4 of 4 below 1); GC events and RSS equal. Then RX-27 (`74fb81d`, flat dispatch arguments and header bloom) landed on `main`: method, url, version, a no-body flag and header absence now arrive as dispatch arguments, so a hello request makes one `Request` call (`reply`) instead of five. Re-measured on `55dc7d7` with and without the prototype (6 interleaved rounds, `bench/gc-instr.sh`): 81.2k vs 80.3k instructions per request, **-1.1%**, below the 3% bar. Dropped: RX-27 already took most of the crossings. The prototype stays on the local branch `rx06-ffi-prototype` (one commit, includes the `test/integration/lazy.test.mjs` change it needs: the RX-27 header probe wraps `Request.prototype.header`). Open lever: `reply` is the one remaining method call per request; converting only it gains about 1%. Revisit if a later change adds per-request `Request` calls. The `gc.sh` A/B of `55dc7d7` against the prototype ran at load 80 (`gc.sh` rounds: RPS 6.1k to 11.1k for one build) and is not used.
  5. *Tooling:* `bench/gc.sh` now reports RSS and V8-thread CPU per request, takes `EXPRESS_RS_DIR` (measure a snapshot without a build) and `APP_NODE_ARGS`; `bench/gc-instr.sh` is new (instruction counts do not move with machine load, so it separates 1 to 3% CPU changes on this shared machine); `test/gc/no-leak.test.mjs` is the AC-3 guard. Note for later: a server that fails to bind (port taken) prints `ready` and exits 0 on the Tokio lane; this cost an hour of confusion and is not fixed here.
