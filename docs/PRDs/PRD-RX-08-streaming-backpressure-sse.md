# PRD-RX-08 — Streaming Responses, Backpressure and SSE

**Status:** NOT STARTED
**Priority:** P1 — AI/LLM apps stream tokens with `res.write()` and Server-Sent Events. Today every chunk waits for `end()`, so SSE does not work at all.
**Complexity:** 6 (MEDIUM) — 6–10 files (+2), new streaming body module (+2), bounded channels across threads with backpressure (+2); risk override: none.
**Owner:** Agent
**Depends on:** PRD-RX-07 (disconnect stops a stream). Coordinate with PRD-RX-03 `compression()` (see Phase 3).

## Context

RX-02 recorded two `ponytail:` ceilings:

1. **Response body is buffered.** `lib/response.js` pushes `res.write()` chunks into `_chunks` and sends them once at `end()`. `res.flushHeaders()` sends nothing. An SSE endpoint never delivers an event.
2. **Request body has no backpressure.** `read_body` in `src/request.rs` forwards every frame through a `NonBlocking` TSFN. A fast uploader fills the V8 heap even when the `Readable` is paused.

A third problem blocks long streams: `handle()` in `src/server.rs` turns a request with no reply after `timeout` (300 s default) into a 500. An SSE stream that lives longer than 5 minutes would break.

## Solution

- **Response body as a stream.** The response is `StreamBody` over a bounded `tokio::sync::mpsc` channel of `Bytes` (capacity in bytes, default 64 KiB, set by `highWaterMark`). `reply()` keeps its one-shot fast path for `res.end(body)` with no prior `write()`. That path must stay as fast as today.
- **Headers go out on the first write.** `res.writeHead()` or `res.flushHeaders()` followed by `res.write()` sends status and headers through the existing oneshot, then hands the channel to hyper. The handler timeout stops at headers sent, so long streams live until the client or the handler ends them.
- **Backpressure, Node contract.** `res.write()` returns `false` when the channel is full. Rust emits `drain` (through a lazily created TSFN, one per streaming response) when space returns. `stream.pipeline(readable, res)` then pauses and resumes the source. Nothing is dropped: a chunk passed to `write()` is either queued or `write()` throws `ERR_STREAM_WRITE_AFTER_END`/`ERR_STREAM_DESTROYED`.
- **Request body backpressure.** Replace push-all with pull: `_read()` asks Rust for the next frame (`readChunk(cb)`). Rust polls `Incoming` only on request, so TCP flow control slows the uploader.
- **SSE with no buffering.** No special API. `res.write()` on a streaming response flushes each chunk to the socket at once (no Nagle, `set_nodelay` is already on). `compression()` (RX-03) flushes after each `res.write()` when `Content-Type` is `text/event-stream`, like the `compression` npm package's `res.flush()`. Add `res.flush()` as a no-op when compression is off.
- **Disconnect.** RX-07's signal closes the channel. `res.write()` then returns `false` and `res` emits `close`.

## Non-Goals

- An SSE helper API (`res.sse()`). Users write `data: ...\n\n` as they do on Express. Add one only if users ask.
- Trailers. HTTP/2-only stream features (RX-12).
- Native multipart parsing. Backpressured `req` lets `busboy`/`multer` stream uploads to disk with bounded memory. See `ROADMAP.md` backlog.

## Acceptance Criteria

- [ ] AC-1 [local]: An SSE route writes one event every 100 ms. The client receives each event within 20 ms of its `write()`, before `end()`. proof: `node --test test/integration/streaming.test.mjs` — Evidence: pending.
- [ ] AC-2 [local]: `pipeline(fs.createReadStream(1 GiB file), res)` to a client that reads at 1 MiB/s keeps process RSS growth under 64 MiB. The received bytes hash-match the file. proof: `node --test test/integration/backpressure.test.mjs` — Evidence: pending.
- [ ] AC-3 [local]: A 1 GiB upload to a handler that pauses `req` for 2 s keeps RSS growth under 64 MiB. All bytes arrive in order. proof: `node --test test/integration/backpressure.test.mjs` — Evidence: pending.
- [ ] AC-4 [local]: `res.write()` returns `false` when the buffer is full and `drain` follows. No chunk is lost or reordered across 10k random-size writes. proof: `node --test test/integration/backpressure.test.mjs` — Evidence: pending.
- [ ] AC-5 [local]: An SSE stream stays open for 2× the handler timeout (test sets `timeoutMs` low) with no 500. proof: `node --test test/integration/streaming.test.mjs` — Evidence: pending.
- [ ] AC-6 [local]: 10,000 concurrent idle SSE streams on one process stay up for 60 s. Record RSS and JS heap size in `## Decisions`. proof: `node bench/sse-hold.mjs` — Evidence: pending.
- [ ] AC-7 [local]: Every streaming test also passes on `express@5.3.0` (`TARGET=express`), except the RSS and 10k-stream measurements, which are recorded for both. proof: `TARGET=express node --test test/integration/` — Evidence: pending.
- [ ] AC-8 [local]: The `res.end(body)` JSON route shows no RPS drop above 3% against the pre-RX-08 commit. Same flags, CPU model recorded. proof: `bench/gate.sh` — Evidence: pending.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Streaming response | `res.write()` → `handle.writeChunk` → mpsc → `StreamBody` in `src/server.rs` (fill `file:line`) | Replaces `_chunks` buffering in `lib/response.js` | AC-1, AC-2, AC-4 |
| Pull request body | `req` `_read()` → `handle.readChunk` → `Incoming::frame()` | Replaces push-all `read_body` TSFN | AC-3 |
| Long-lived streams | headers sent → handler timeout disarmed | Changes `handle()` timeout scope | AC-5 |

## Execution Phases

#### Phase 1: Streaming response body
**Status:** NOT STARTED
**Files:** `src/request.rs`, `src/server.rs`, `src/stream.rs`, `lib/response.js`, `test/integration/streaming.test.mjs`
**Implementation:** red SSE test first on both targets. Keep the one-shot fast path. Timeout scope to headers.
- [ ] Chunks reach the client as written. proof: `node --test test/integration/streaming.test.mjs` — covers AC-1, AC-5.

#### Phase 2: Backpressure both ways
**Status:** NOT STARTED
**Files:** `src/request.rs`, `src/stream.rs`, `lib/request.js`, `lib/response.js`, `test/integration/backpressure.test.mjs`
**Implementation:** byte-bounded channel, `write()` return value, lazy `drain` TSFN, pull-based `_read()`.
- [ ] Bounded memory, no lost chunks. proof: `node --test test/integration/backpressure.test.mjs` — covers AC-2, AC-3, AC-4.

#### Phase 3: SSE scale, compression flush, regression
**Status:** NOT STARTED
**Files:** `bench/sse-hold.mjs`, `src/native/compress.rs` (only if RX-03 has landed; else add an RX-03 AC)
**Implementation:** flush per write for `text/event-stream`. Run both suites and the RPS gate.
- [ ] Scale and no regression. proof: `node bench/sse-hold.mjs && TARGET=express node --test test/integration/ && bench/gate.sh` — covers AC-6, AC-7, AC-8.
