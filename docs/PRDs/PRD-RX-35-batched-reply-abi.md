# PRD-RX-35 — Batched reply ABI: one napi call per batch, not one per response

**Status:** NOT STARTED (design + measurements recorded 2026-12-11)
**Priority:** P1 — the owner goal is 2x `fulmine.js`; `api` (1.95x) and `json-post@4c` (1.65-1.84x) are the two rows under it, and this crossing is the only per-request item on both big enough to carry them over.
**Complexity:** 6 (MEDIUM-HIGH) — 4-6 files (+1), a frame codec across the bridge (+2), reply ordering and the `sent` signal in a deferred flush (+2), both lanes (+1); risk override: a response lost or reordered on one connection.
**Owner:** Agent
**Depends on:** PRD-RX-27 (flat dispatch ABI, the other direction), PRD-RX-23 (batching), PRD-RX-29 (deferred ETag, which already crosses `etag` as a flag).

## Context

`Request::reply` is one napi class call per response. Measured on the V8 thread with `process.hrtime` around the call (`/tmp/replycost.mjs`, `oha -c 100`, Tokio lane, 2026-12-11):

| row | body | `reply` | share of the row's V8-thread time |
|---|---|---|---|
| `json-post` | 90 B | **2.0 us** | 22% |
| `api` | 2248 B | **3.4-3.6 us** | 16% |

Reference points under the same wrapper: `Request.discardBody()` (no arguments) 0.80 us, the `conditional` getter 0.65 us, `header('accept-encoding')` 1.06 us. Under load a class call costs 0.5-0.8 us before any argument is read (the hot-loop microbenchmark reads 240-430 ns). The Tokio lane puts **83 requests in one JS entry** at `-c 100` (`jsDispatchCount`/`jsEntryCount`), so a batch pays that call 83 times to hand over 83 finished responses.

The dispatch direction is already flat (RX-27: `[handle, head word, url, bloom]` per request in one array). The reply direction is the remaining per-request FFI cost on every JS-handled row.

Three cheaper shapes were measured and reverted (see `docs/performance-log.md`, 2026-12-11):

1. **Move the send to a writer thread** (`reply` queues the `Reply`, one condvar wake per batch): api 0.970x free / 1.011x pin, and the wrapped cost stayed at 3.43 us. The `oneshot::send` is not the cost.
2. **Cross the body as a `Buffer`** over 256 B (`Either<&[u8]>`, a Rust memcpy) instead of a JS string: api 0.969x / 0.981x. `Buffer.from` allocates per request, and V8's one-byte-string write already copies at about 1.5 GB/s.
3. **Pre-declare the per-request response flags** so a middleware does not transition the shape: api 0.983x / 1.006x.

By elimination the cost is the napi call, its argument marshaling and the per-call handle scope — i.e. the number of calls, not what each one does.

## Solution

One native call per JS batch, carrying every finished response of that batch as one flat frame.

1. **JS side (`lib/response.js`, `lib/batch.js`).** `_send`'s one-shot path appends the reply to a per-batch list instead of calling `reply`: `(handle, status, flags, etagMode, headString, body)` where `flags` packs `compress` and the `Buffer`/string case of the body. After `run(batch)` in `drive()`, one call hands the list over (`flushReplies(...)`), so the napi calls per batch go from N to 1. Streaming replies (`writeChunk`/`endStream`) and `destroy()` keep their own calls: they are not one-shot and are rare.
2. **Frame codec (`src/replies.rs`, new).** Rust copies each head and body into one `Vec<u8>` frame (`u32 handle id, u16 status, u8 flags, u8 etag, u32 head_len, u32 body_len, head, body`, little-endian), or — simpler and preferred — takes parallel `Vec<ClassInstance<Request>>`-free arguments: the handles as a `Buffer` of ids if PRD-RX-27's slot table lands, else the classes in a `Vec` and the rest as one frame `Buffer`. Pick the cheaper of the two at implementation time and record it.
3. **Deliver.** Each frame builds the same `Reply` as today and sends it on its connection's oneshot, in frame order, from the V8 thread (no writer thread: measured above to be neutral). A frame whose receiver is gone is reported, not retried: `flushReplies` returns `null` when every send succeeded, or the byte-mask of failed indices, and JS routes those through `res._lost()` (today `reply`'s `false` does that per call).
4. **Both lanes.** The libuv lane reads `Outcome` the same way; it gets the same flush, so both lanes keep one behavior (RX-22 rule).
5. **Rule 2 stays true.** A request that never replies (a streamed reply, a destroyed socket) writes no frame. Nothing is allocated per request on the V8 side beyond the head/body strings JS already builds.

## Non-Goals

- The dispatch direction (RX-27 is done).
- Replacing `res.json`'s `JSON.stringify` (user work, shared with fulmine; 11.9 us of the api row's 21.0 us).
- A shared-memory ring buffer with slot reuse (that is the full RX-27 ABI and needs the lifetime work in its AC-4).

## Acceptance Criteria

- [ ] AC-1 [local]: `reply` is < 1.0 us per response on the `api` and `json-post` rows, measured with the same `process.hrtime` wrapper the numbers above came from (44-frame batches at `-c 100`), and the per-batch call count is 1 for N one-shot replies.
- [ ] AC-2 [bench]: `api` >= 2.00x and `json-post@4c` >= 2.00x `fulmine.js` in `bench/workloads.sh` (RUNS=3 DUR=8, interleaved), and no row drops: `hello`, `routes-1000`, `realistic-stack`, `hello-pure`, `routes-pure`, `static-*`, `equal-core` all at or above their current ratios.
- [ ] AC-3 [local]: ordering, disconnect and streaming unchanged: `test/integration/batch.test.mjs`, `disconnect.test.mjs`, `streaming*.test.mjs`, `sse-*.test.mjs`, `ws-native.test.mjs` green on the Tokio lane, `npm run test:uv` green, `TARGET=express` green, vendored compat 1261/1261.
- [ ] AC-4 [local]: Rule 2 holds: a request that answers with a stream or is destroyed contributes no frame (`jsDispatchCount`-style counter for frames).
- [ ] AC-5 [gate]: `bench/gate.sh` (500 conns, 30 s: 0 errors, flat RSS) and `test/gc/loop-fairness.test.mjs` pass; release `.node` size delta recorded under Decisions.

## Evidence from the design session (2026-12-11)

- api's V8 thread is one core at 97% (21.0 us per request at 46,143 RPS, `/proc/<pid>/task/<pid>/stat`); `JSON.stringify` of the row's own payload is 11.9 us of it (`res.json` 42-45k RPS vs `res.end(precomputed)` 97-117k, same headers and body); `reply` is 3.6 us.
- json-post's V8 thread: `reply` 2.0 us of 9.1 us, `takeJson` ~0.6, `JSON.parse` 0.9, headers 0.6, router+dispatch 0.6, `JSON.stringify` 0.5.
- The three reverted attempts (numbers above) are the reason this PRD exists instead of an iteration.

## Decisions

- 2026-12-11: batch at the JS entry boundary (`drive()`), because that is where the join already happens (RX-23) and because 83 replies share one entry.
- 2026-12-11: report failures as a mask, not per reply, so the common path allocates nothing.

- 2026-12-11: use a flat JS array with the existing Request wrappers because dispatch has no handle table. Keep header and UTF-8 body strings in their current representation and pack compression and ETag mode into one word. Snapshot byte bodies at end() to preserve their contents until flush. Defer receiver-loss handling to the finish callback's next tick so it runs in the request's async context.

## Evidence 2026-12-11 (merged)

- Implemented from the Codex lane's commit `2a0d341` (temp repo) as `1883460`, merged as `f44e74c`.
- Reply crossing (`-c 100`, own `process.hrtime` around `flushReplies` / `replyFrameCount`): api 3.4-3.6 -> **2.66 us**, json-post 2.0 -> **1.42 us**; 41.7-48.4 frames per flush.
- AC-1 (<1.0 us) **not met**: with one call per batch the remaining cost is the 5 typed `Array` reads per reply inside Rust (~0.3-0.5 us each). A binary record buffer (one `Buffer` per batch, offsets decoded in Rust) is the follow-up; the queue/flush half is in.
- AC-2: **api 53,144 vs fulmine 22,903 = 2.32x PASS**; json-post@4c 97,907 vs 58,941 = 1.66x (load ~18) and 1.84x quiet (110,269), i.e. still short of 2.00x.
- Paired A/B vs main: json-post +8.8 % free / +2.8 % pinned. Gates: build ok, batch+disconnect 6/6, compat 1261/1261, `npm test` green, `bench/gate.sh` AC-4/5/6 PASS (7.12x), loop-fairness green, `cargo test --lib` 44/44.
