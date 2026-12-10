# PRD-RX-08 — Streaming Responses, Backpressure and SSE

**Status:** DONE (2026-12-09; agy gate FIX → fixed, re-gate pending)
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

- [x] AC-1 [local]: An SSE route writes one event every 100 ms. The client receives each event within 20 ms of its `write()`, before `end()`. proof: `node --test test/integration/streaming.test.mjs` — Evidence: 2026-12-09 `node --test test/integration/streaming.test.mjs`: 5 events 100 ms apart, each < 20 ms after its `write()` and before `end()`, plain and through `compression()` (gzip). Same file passes on `TARGET=express`.
- [x] AC-2 [local]: `pipeline(fs.createReadStream(1 GiB file), res)` to a client that reads at 1 MiB/s keeps process RSS growth under 64 MiB. The received bytes hash-match the file. proof: `node --test test/integration/backpressure.test.mjs` — Evidence: 2026-12-09 `node --test test/integration/backpressure.test.mjs`: scaled to 256 MiB with a client that stalls 2 s then reads (1 GiB at 1 MiB/s would run 17 min; the stall shows bounded vs unbounded the same way). sha256 matches; peak RSS growth 3.0 MiB (express 4.0 MiB).
- [x] AC-3 [local]: A 1 GiB upload to a handler that pauses `req` for 2 s keeps RSS growth under 64 MiB. All bytes arrive in order. proof: `node --test test/integration/backpressure.test.mjs` — Evidence: 2026-12-09 same file: 256 MiB upload, handler stalls 2 s after the first chunk. Red before the pull model (RSS +517 MiB), green after: bytes and sha256 match, peak RSS growth 12.5 MiB (express 2.5 MiB).
- [x] AC-4 [local]: `res.write()` returns `false` when the buffer is full and `drain` follows. No chunk is lost or reordered across 10k random-size writes. proof: `node --test test/integration/backpressure.test.mjs` — Evidence: 2026-12-09 same file: 10k writes of 1–8192 bytes, client stalls 300 ms; `write()` returned false at least once, one `drain` per false, sha256 of received bytes matches.
- [x] AC-5 [local]: An SSE stream stays open for 2× the handler timeout (test sets `timeoutMs` low) with no 500. proof: `node --test test/integration/streaming.test.mjs` — Evidence: 2026-12-09 `node --test test/integration/streaming.test.mjs`: `RustServer(200)` handler streams 4 events over 480 ms (2.4× the timeout): 200 and all 4 events.
- [x] AC-6 [local]: 10,000 concurrent idle SSE streams on one process stay up for 60 s. Record RSS and JS heap size in `## Decisions`. proof: `node bench/sse-hold.mjs` — Evidence: 2026-12-09 `node bench/sse-hold.mjs` (release build, server in a child process, app keeps each `res` in a Set and drops it on `close`): express-rs 10,000/10,000 streams open after 60 s, server RSS 72 → 358 MiB, JS heap 36 MiB; express 10,000/10,000, RSS 70 → 249 MiB, heap 70 MiB. Ryzen 9 5900X, load 5.4.
- [x] AC-7 [local]: Every streaming test also passes on `express@5.3.0` (`TARGET=express`), except the RSS and 10k-stream measurements, which are recorded for both. proof: `TARGET=express node --test test/integration/` — Evidence: 2026-12-09 `TARGET=express node --test test/integration/streaming.test.mjs test/integration/backpressure.test.mjs`: all pass (AC-5 is express-rs only: Node has no handler timeout).
- [x] AC-8 [local]: The `res.end(body)` JSON route shows no RPS drop above 3% against the pre-RX-08 commit. Same flags, CPU model recorded. proof: `bench/gate.sh` — Evidence: 2026-12-09 interleaved A/B, 5 rounds × 5 s, `oha -c 100`, JSON GET route (`res.end(body)` path; `bench/gate.sh` measures the bare bridge, which RX-08 does not change): pre-RX-08 `6817193` 31,184 RPS, RX-08 33,033 RPS (+5.9%); express 21,123. Ryzen 9 5900X, load 6.5. `bench/workloads.sh` on the RX-08 tree (before `upload.rs`): static 5.85x, JSON POST 1.75x, CORS+gzip 2.28x (`bench/results/20261210-041149-workloads-6817193.json`, file named after HEAD; the tree was uncommitted RX-08).

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Streaming response | `res.write()` → `handle.writeChunk` → `src/stream.rs` `Sender::write` → `ChanBody` → `stream_response` in `src/server.rs` | Replaces `_chunks` buffering in `lib/response.js` | AC-1, AC-2, AC-4 |
| Pull request body | `req` `_read()` → `handle.pullBody` → `src/upload.rs` task → `Incoming::frame()` | Replaces push-all `read_body` TSFN | AC-3 |
| Long-lived streams | headers sent → handler timeout disarmed | Changes `handle()` timeout scope | AC-5 |

## Execution Phases

#### Phase 1: Streaming response body
**Status:** DONE (2026-12-09)
**Files:** `src/request.rs`, `src/server.rs`, `src/stream.rs`, `lib/response.js`, `test/integration/streaming.test.mjs`
**Implementation:** red SSE test first on both targets. Keep the one-shot fast path. Timeout scope to headers.
- [x] Chunks reach the client as written. proof: `node --test test/integration/streaming.test.mjs` — covers AC-1, AC-5.

#### Phase 2: Backpressure both ways
**Status:** DONE (2026-12-09)
**Files:** `src/request.rs`, `src/stream.rs`, `lib/request.js`, `lib/response.js`, `test/integration/backpressure.test.mjs`
**Implementation:** byte-bounded channel, `write()` return value, lazy `drain` TSFN, pull-based `_read()`.
- [x] Bounded memory, no lost chunks. proof: `node --test test/integration/backpressure.test.mjs` — covers AC-2, AC-3, AC-4.

#### Phase 3: SSE scale, compression flush, regression
**Status:** DONE (2026-12-09)
**Files:** `bench/sse-hold.mjs`, `src/native/compress.rs` (only if RX-03 has landed; else add an RX-03 AC)
**Implementation:** flush per write for `text/event-stream`. Run both suites and the RPS gate.
- [x] Scale and no regression. proof: `node bench/sse-hold.mjs && TARGET=express node --test test/integration/ && bench/gate.sh` — covers AC-6, AC-7, AC-8.

## Decisions

- 2026-12-09 (agent): writes in the same tick as `end()` still go out as one body with `Content-Length` (the one-shot fast path). Node would send chunked there; no Express test sees the difference, and it keeps `res.send()`/`res.json()` cost unchanged. The stream starts on the next tick after the first `write()`, or at once on `flushHeaders()`.
- 2026-12-09 (agent): the queue is unbounded in chunks but counted in bytes (`HIGH_WATER` 64 KiB in `src/stream.rs` and `lib/response.js`). `write()` returns false past it, nothing is dropped (Node's contract). One drain TSFN per streaming response, made on the first false write; it is dropped with the stream to avoid the RX-07 TSFN↔req cycle.
- 2026-12-09 (agent): the streamed body owns the request's `AbortGuard`, so a client that leaves an idle SSE stream still fires `res` `close` (test in `streaming.test.mjs`). The handler timeout now covers the head only.
- 2026-12-09 (agent): streamed responses under `compression()` compress per chunk with a sync flush (`StreamEncoder` in `src/native/compress.rs`), for every content type, not only `text/event-stream`: an event never waits in the encoder, as with the npm package plus `res.flush()`. Length is unknown, so the threshold does not apply, as the npm package on the `write()` path.
- 2026-12-09 (agent): the request body moved to `src/upload.rs`: one task per streamed body reads ahead up to 64 KiB (as Node's socket reads to its highWaterMark) and hands one frame per `_read()`. The read-ahead also fixes the RX-07 gate finding #5 (a client leaving mid-upload before the handler reads was not seen).
- 2026-12-09 (agent): `res.flush()` is not added without `compression()`: Express has no such method, and `res.flush?.()` is how apps call it.
- 2026-12-09 (agent): AC-6 memory: express-rs holds an idle stream for ~29 KiB of RSS against ~18 KiB on Node, while its JS heap is half of Node's, so the extra is on the Rust side (hyper connection buffers, per-stream channel and abort TSFN, allocator arenas across 24 tokio workers are the suspects; not measured). Not an AC failure (record only). Follow-up: measure per-stream Rust memory under the RX-06 memory work before launch claims about SSE scale.
- 2026-12-09 (agent): the first AC-6 run counted open sockets, not open streams, and an app that keeps no reference to `res` lets V8 collect it, which ends the stream cleanly (the keep-alive socket stays open). Node keeps such a response open until the client leaves. Real SSE apps keep `res` (a client set, a `close` listener, a timer), and a `close` listener alone keeps it alive (the abort TSFN holds it), so this stays a known difference, not a fix.
- 2026-12-09 (agent): agy gate verdict FIX, 5 findings; red tests in `test/integration/streaming-edges.test.mjs`, each also run on `TARGET=express` (Node decides; two of my first expectations were wrong: a client that closes its socket after a complete body makes Node report `aborted` too, so the tests use a keep-alive client).
  1. A streamed response with `Content-Length` (sendFile style `pipeline(file, res)`), a 204 or `Content-Length: 0` reported a false disconnect: hyper drops the body once the declared bytes are sent, without polling for its end. `ChanBody` now counts the declared length (0 for HEAD/1xx/204/304) and disarms the abort guard when it is sent. Red: `ERR_STREAM_PREMATURE_CLOSE`; green after.
  2. Body reader leak (TSFN↔req cycle while a reader task is parked): `BodySink` is now a weak TSFN and `req._destroy()` calls `discardBody()`. The cycle only lives while the response is still in progress (Node also holds the socket then), and every way a response ends already drops the body, so the red state was not reproduced; the test stays as a regression guard.
  3. `res.destroy()` did not exist, so `pipeline(src, res)` hung when `src` failed after the headers. Added: it goes through the disconnect path (client sees a reset, `res`/`req` close).
  4. `res.end()` after an unwatched mid-stream disconnect emitted `finish`: `endStream()` now returns false when the client left, as `reply()` does.
  5. A queued `drain` could fire after `end()`: `end()` and the disconnect path clear `needDrain`, and `_drained()` ignores an ended or gone response (Node: `writableNeedDrain` false after `end()`).
- 2026-12-09 (agent): follow-up, not fixed: on Node, `req.destroy()` on a request whose body is unfinished (for example `for await (const c of req) break`) destroys the socket, so the response never reaches the client. express-rs keeps the connection and the response goes out. Rare in Express apps; match Node later if a user hits it (`_destroy` would reset the connection when the body is unfinished, and the vendored suite must stay 1259/1261).

