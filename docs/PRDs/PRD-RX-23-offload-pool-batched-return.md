# PRD-RX-23 — Offload Pool with Batched Return (Layer 3)

**Status:** IN PROGRESS — Phases 1-2 done 2026-12-10 (branch rx23-offload). Open: AC-3 (api row 1.32x fulmine on the Tokio lane, 0.92x on the uv lane, smoke; target 1.5x)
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

- [x] AC-1 [local]: RX-03 native tests (static, body, CORS, compression, composition, order) pass on the libuv lane. proof: `LANE=uv node --test 'test/native/*.test.mjs'` — Evidence: 2026-12-10 (release `.node`): 19 tests, 16 pass, 3 skipped, 0 fail. Before (base `9004ee1`): 18 tests, 12 pass, 6 fail. The 3 skips need a streamed reply, which is RX-22 (same cause as the skipped async-context `drain` test in RX-21 AC-7): "static before compression(): a large file served by the JS static layer stays plain" (1.2 MiB goes to the JS static layer, which streams), "one compression() instance shared by two apps compresses in both" (the second app runs the JS compression package, which streams), "a JS middleware registered before express.static still runs first" (JS static layer). One assertion in "AC-1: static hit" is skipped on uv: the directory index `/sub/` goes through the JS static layer. The directory argument of the PRD proof (`test/native/`) fails on Node 24 (`Cannot find module`), so the glob is used. Tokio lane 19/19 and `TARGET=express` 17 pass, 2 skipped, as before.
- [x] AC-2 [local]: While a 2 MiB response is brotli-compressed, a hello request on the same server keeps p99 under 2x its idle p99 (the V8 thread is not blocked). proof: `node --test test/native/offload.test.mjs` — Evidence: 2026-12-10. `LANE=uv` and the Tokio lane, 5 runs each, 10 of 10 pass; hello p99 under load vs idle (ms): uv 1.16/0.78, 1.27/0.67, 1.18/0.79, 1.04/1.12, 1.58/0.94; Tokio 1.13/0.97, 2.17/1.25, 1.38/0.90, 1.29/0.82, 1.23/1.94. The client runs in two child processes (load and timing) so neither shares the server's thread; ETag is off for the 2 MiB route (hashing it is about 2 ms of JS-thread time that no offload removes). Red proof: a build whose uv `compress_reply` encodes inline fails the test every time (hello p99 41.75, 40.95 and 44.17 ms under load vs 1.24, 0.91 and 1.47 ms idle). The test allows 1 ms of slack over 2x idle (an idle p99 under 1 ms is scheduler noise on a shared machine); the inline build is 40x over, and every passing run above also meets the literal 2x. Skipped on real Express (its compression runs on libuv's pool through streams).
- [ ] AC-3 [local]: The `api` workload (CORS + compression + JSON) is ≥1.5x `fulmine.js` in the same run, one process each. proof: `npm run bench -- api` — Evidence: ❌ 2026-12-10 (smoke, `DUR=5 RUNS=3`, load 5-9/24, shared machine). Tokio lane: express 9,891, express-rs 28,512, fulmine 21,666 = **1.32x fulmine** (2.88x express; was 0.97x in the architecture doc's 2026-12-09 table, +19% from Phase 1 in the A/B). uv lane (`LANE=uv`): express 10,362, express-rs 19,287, fulmine 20,949 = **0.92x fulmine** (1.86x express). Missed by 0.18x on the Tokio lane. The paired A/B of Phase 1 (below) measured the Tokio lane at 32,473, which would be about 1.5x against this run's fulmine, so the gap is inside the noise of this machine but not shown to be closed. Left open. `bench/workloads.sh` has an `api` row now (it had none; `workloads-app.mjs` already had the app).
- [x] AC-4 [local]: On the Tokio lane, JS dispatch under 100 connections makes fewer JS entries than requests (batches > 1), and the hello RPS on that lane does not drop. proof: `node --test test/integration/batch.test.mjs && bench/gate.sh` — Evidence: 2026-12-10. `batch.test.mjs`: 2 pass (4,000 requests over 100 keep-alive connections make fewer `jsEntryCount()` entries than `jsDispatchCount()` requests; a lone request on one connection is exactly one entry, so nothing waits for a batch to fill). Red before: `jsEntryCount` did not exist. `bench/gate.sh` (500 connections, 30 s, 3 runs): express-rs 134,115 / 136,359 / 138,776 RPS, 0 non-2xx, 0 socket errors, 6.70x express, AC-4/5/6 PASS. No RPS drop, measured by interleaved A/B (below): pinned to one core hello +26% and json-post +14%, unpinned hello +42%, json-post +19%, api +19%.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Tier 2 offload | `app.listen()` on the uv lane → `registerNative` → `UvServer.addStatic` / `addCompress` → `offload_static` (static stages) and `compress_reply` (JS replies) → Tokio pool → `ConnWake` → `WakeQueue` → `uv_async` → `Conn::drive` | New on the libuv lane (static and compression answered 501 there before); reuses RX-03 Rust code | `LANE=uv node --test 'test/native/*.test.mjs'`, `offload.test.mjs` |
| Batched JS dispatch | Tokio lane request → queue → one JS entry per batch | Replaces one TSFN call per request | AC-4 |

## Execution Phases

#### Phase 1: Queue and wake
**Status:** DONE 2026-12-10
**Files:** `src/async_queue.rs` (not `src/uv/`: that module is unix-only, the Tokio lane builds everywhere), `src/server.rs`, `lib/express.js`, `lib/bridge.js`, `test/integration/batch.test.mjs`, `bench/ab.sh`
- [x] Batches form under load on the Tokio lane with no RPS drop. proof: `node --test test/integration/batch.test.mjs && bench/gate.sh` — covers AC-4.

#### Phase 2: Offload native middleware from the libuv lane
**Status:** DONE 2026-12-10 (AC-3 open)
**Files:** `src/uv/mod.rs`, `src/native/compress.rs` (`plan` split from `apply`), `src/native/cors.rs`, `src/server.rs` (`Native`, `run_stages`, `runtime`, `build_parts` shared with the uv lane), `lib/native.js`, `test/native/offload.test.mjs`, `test/native/fixtures/offload-client.mjs`, `bench/workloads.sh`
- [x] Native tests pass on the libuv lane and the V8 thread stays free. proof: `LANE=uv node --test 'test/native/*.test.mjs'` — covers AC-1, AC-2.
- [ ] Heavy-work row beats fulmine. proof: `npm run bench -- api` — covers AC-3 (1.32x Tokio, 0.92x uv, open).

## Decisions

- 2026-12-10 (agent, post-merge fix: Tokio-lane event-loop starvation and 1.2 GiB RSS). **Cause 1:** `Handler::dispatch` called the TSFN each time the queue went from empty to not empty, also while JS still ran the previous batch. Node's TSFN `Dispatch()` then ran the next batch in the same `uv_async` callback, up to 1,000 times, so timers, `setImmediate` and the N-API finalizers (drained in the check phase) stopped for the whole load. Live `Request` handles grew with every request. **Cause 2:** `RequestParts::Live` kept the uri and header values as slices of hyper's 8 KiB `read_buf`, so each live handle pinned about 10 KiB. **Fix:** (1) `AsyncQueue` is single flight: a push wakes JS only when JS is idle; `take()` makes JS idle only when it finds the queue empty; `reset()` re-arms the wake after a failed TSFN call. (2) `add_route`/`set_fallback` return a `BatchQueue`; `lib/batch.js` `drive()` runs one batch, then pulls the next one in `setImmediate`, so the loop turns between batches (`lib/express.js`, `lib/bridge.js`, two raw-API tests). (3) `Request::new` copies the head (`RequestParts::owned`) on the thread that parsed it, on both lanes; the `Live` variant is gone. No allocator change.
  - Red/green: `test/gc/loop-fairness.test.mjs` (4 child-process keep-alive clients x 50 connections, 2 s, 20 us of JS per request). Before (main `4e60309`): max timer gap 1,247 ms, 26,715 live handles: FAIL. After: Tokio lane gap 13 ms, 6,145 live, RSS +55 MiB; uv lane gap 19 ms, 4,872 live; `TARGET=express` gap 25 ms: PASS. The live bound is 12,000, not 2,000: finalizers trail GC by about one young generation of handles (~5k), the same on the uv lane. Unit tests: `async_queue` (idle, re-arm, reset), `owned_parts_release_backing_slab_and_preserve_headers`.
  - Release build, `RUNS=1 DUR=5 RECORD=0 bench/workloads.sh hello routes-1000 realistic-stack` (Ryzen 9 5900X, 24 threads, load 10-11 shared, `oha -c 100 -z 5s -w`), express / express-rs (Tokio lane): hello 24,357 / 58,408 (2.40x), RSS 103 / 119 MiB; routes-1000 6,115 / 36,229 (5.92x), 104 / 132 MiB; realistic-stack 11,452 / 15,879 (1.39x), 108 / 139 MiB. The run before the fix (`20261210-205825-workloads-81b5d76.json`): realistic-stack 15,709 req/s at 1,200 MiB. RPS holds, RSS falls by 8.6x.
  - `RUNS=1 bench/gate.sh` (500 connections x 30 s): express 19,500 req/s, RSS 132 -> 132 MB; express-rs 129,566 req/s (6.64x), RSS 89 -> 90 MB (was 4.8 GiB).
  - uv lane cost of the copy, `bench/ab.sh hello` (5 rounds x 4 s, main snapshot vs fix, load 5-6): free 0.991x, 1-core pinned 1.050x paired: no change beyond noise. `bench/ab.sh realistic-stack` (new workload in `ab.sh`): free 0.999x, pinned 0.973x.
  - ⚠️ Found, not caused by this fix: on the uv lane pinned to 1 core, realistic-stack is below Express before and after it (main 10,776, fix 10,488, express 11,940 req/s, load 10). Follow-up recorded in ROADMAP work, not fixed here.

- 2026-12-10 (agent, agy Neon High gate on `5eb9e82`: FIX, 4 findings, all fixed):
  1. `WakeQueue::push` drops a wake once the server has finished, and `check_drained` drops the wakes libuv cancels: a pool task ending after close no longer leaks a `ConnWake` <-> `WakeQueue` cycle. Not reproducible deterministically (a race with close), so no test.
  2. AC-2 proof hardened: the load client exits 1 on any `/big` reply that is not a 200 with a non-empty brotli body, and the test requires it alive with >= 1 good download in the window. Red check: `/big` returning 501 fails the test.
  3. `runBatch` fails a request that throws before the app could answer (500, a second reply is refused), so it no longer waits for GC. No test: node:test fails any test whose code raises an uncaught exception, which this path rethrows on purpose.
  4. A panicking encoder answers 500 instead of a 200 whose head already says br/gzip with an empty body (uv `compress_reply` and `Compressor::apply`). Not reachable without a test hook.

- 2026-12-10 (agent, after the lane review): the uv lane hops to the pool only when a static stage could serve the request (GET/HEAD under its mount, checked without I/O); other requests go straight to JS. A root-mounted `express.static` still needs the stat for every GET, as JS serve-static did before (reviewer measured ~0.96x, within noise, on static + dynamic route). This also makes the helper `cfg(unix)`, which fixes `cargo clippy --target x86_64-pc-windows-msvc -D warnings`.
- 2026-12-10 (agent, verification on the release build, smoke, load 3): hello on the Tokio lane at 1 core is now 1.12x express (was 0.85x before batching, RX-21 A/B), unpinned 2.73x. json-post@1c stays ~0.99x express (reviewer 16,857 vs 17,110): the owner's hard-gate row is still open for RX-22.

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

- 2026-12-10 (agent, Phase 2): **What runs where on the uv lane.** (1) Static stages (and the compression of what they serve, and the `cors()` headers on a static hit) run as one `run_stages` task on `runtime().spawn`; the V8 thread polls the join handle. Only requests of an app with a static stage pay this hop. A miss returns the request with the static-miss bitmask, so the JS static layer skips its own lookup as on the Tokio lane. (2) A JS reply that passed the `compression()` layer: `Compressor::plan` (negotiation, `Vary`, threshold, headers: cheap) runs on the V8 thread; only the encoding goes to `spawn_blocking`, so an uncompressible or small reply costs no hop. (3) The CORS preflight stays tier 0 on the V8 thread (no I/O). (4) Body buffering stays on the V8 thread: the socket read is a libuv callback there and nothing of it is CPU work (the limit check is native, `JSON.parse` is V8's); moving it would add a hop and no free time. The PRD text lists it for the pool; it is not moved.
- 2026-12-10 (agent, Phase 2): **Same queue and wake as the PRD asks, no new callback.** A task's completion wakes the hyper connection future through its `ConnWake`, which pushes into the lane's `WakeQueue` and calls `uv_async_send`; libuv merges the sends and one `on_async` drives every woken connection (already `contain()`-guarded). No new `extern "C"` function was added, so there is nothing new for `uv::contain()` to wrap. A panic in an offloaded static task turns into a 500 for that request (`JoinError`), not a connection or lane failure.
- 2026-12-10 (agent, Phase 2): **Inline vs offloaded encoding, A/B (api row, uv lane, free, 5 rounds x 4 s).** Encoding up to 32 KiB inline on the V8 thread: 12,405 vs 18,135 req/s offloaded (0.68x): DISCARD. The 2.4 KB JSON body costs more to gzip than the hop. Encoding on `runtime().spawn` instead of `spawn_blocking`: 18,038 vs 18,797 req/s (paired 1.03x, medians lower): inside the noise, DISCARD (`spawn_blocking` also keeps the workers free for file reads and matches what the Tokio lane does for big bodies).
- 2026-12-10 (agent, Phase 2): **Pool size.** The shared runtime keeps its default worker count (cores), not `cores - 1`. The Tokio lane uses the same runtime for all its sockets; a second runtime for the uv lane would double the threads of an app that never mixes lanes. The uv lane only sends file and encode work to it, and the OS places the V8 thread. Not measured: a `cores - 1` pool.
- 2026-12-10 (agent, Phase 2): **uv lane answered 501 for any `compression()` or static file before this.** The JS `compression` package and `send` stream their reply, and streamed replies are RX-22. The A/B "base" columns for uv api and static below are therefore 501 replies (`bench/ab.sh` warns on every such round; the new build had none), not a working baseline: no workload got slower, two went from failing to serving. Hello and json-post on the uv lane did not change (below).
- 2026-12-10 (agent, Phase 2): **x-powered-by on native static hits is a snapshot at `listen()`** (as on the Tokio lane), while tier 0 (404, preflight) still reads it live. `registerNative` now calls `setPoweredBy` and `setMimeTypes` on both lanes.
- 2026-12-10 (agent, Phase 2): **Not built.** Streamed replies and streamed file bodies on the uv lane (RX-22): large static files (over 1 MiB), directory indexes, ranges and the JS compression package still answer 501 there. `cores - 1` pool. A `uv_async` queue for the Tokio lane (the TSFN does the wake).

**A/B before and after, Phase 2** (`bench/ab.sh`, base `9004ee1` vs this branch, 7 rounds x 4 s, `oha -c 100`, load 5-9/24, smoke). Median req/s, paired ratio vs base on the same lane in brackets:

| Row | uv lane 1 core: base -> now | uv lane unpinned: base -> now |
|---|---|---|
| hello | 27,398 -> 27,464 (1.00x) | 27,997 -> 27,687 (0.99x) |
| json-post | 19,613 -> 19,422 (0.99x) | 20,647 -> 20,258 (0.98x) |
| api | 4,712 (501s) -> 9,288 | 9,959 (501s) -> 19,199 |
| static (br) | 3,137 (501s) -> 9,727 | 10,060 (501s) -> 52,892 |

`bench/workloads.sh` api row, `DUR=5 RUNS=3` (smoke): Tokio lane 28,512 req/s vs fulmine 21,666 = 1.32x (p99 5.7 vs 6.9 ms; RSS 1,086 vs 150 MiB); uv lane 19,287 vs 20,949 = 0.92x (p99 7.9 vs 7.4 ms; RSS 120 vs 150 MiB). Raw: `bench/results/20261210-095123-workloads-9004ee1.json` (Tokio), `...-095233-...` (uv), `...-095651-...` (hello and json-post, Tokio).
