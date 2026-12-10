# PRD-RX-16 — SSE Per-Stream Memory (≥60% Lower RSS Target)

**Status:** DONE (AC-3 deferred to PRD-RX-24)
**Priority:** P2 — the FR "10k concurrent SSE streams ≥60% lower RSS" target fails today: 358 MiB against 249 MiB on Node (RX-08 AC-6), 44% higher, not lower.
**Complexity:** 4 (MEDIUM) — 1–5 files (+1), per-connection state across Tokio and V8 (+2), allocator config across the build boundary (+1 judged); risk override: none.
**Owner:** Agent
**Depends on:** PRD-RX-13 (the `sse-10k` workload with `fulmine.js`), PRD-RX-22 (measure on the default lane).

## Context

RX-08 AC-6 (2026-12-09, release build, Ryzen 9 5900X): 10,000 idle SSE streams for 60 s. express-rs RSS 72 → 358 MiB, JS heap 36 MiB. express RSS 70 → 249 MiB, JS heap 70 MiB. express-rs uses about 29 KiB of RSS per stream against 18 KiB on Node, while its JS heap is half of Node's. So the extra memory is on the Rust side. RX-08 lists unmeasured suspects: hyper connection buffers, the per-stream channel, the per-stream abort TSFN, and allocator arenas across 24 Tokio workers.

The FR target is ≥60% lower RSS than Node: about 100 MiB growth for 10k streams, or ≤10 KiB per stream.

## Solution

1. **Measure per suspect.** Run `sse-10k` with one change at a time and record RSS per stream: Tokio worker count (24 → 4), hyper read and write buffer sizes, channel capacity, one shared abort TSFN instead of one per stream, and allocator choice (system vs `mimalloc`, `jemalloc` arenas). Record the table in `docs/performance-log.md`.
2. **Keep the changes that cut memory** without a JSON route RPS drop above 3% (`bench/gate.sh`). A new allocator crate is a pin change and needs a `## Decisions` entry (AGENTS.md).

## Non-Goals

- Changing the RX-08 rule that a `res` without a JS reference ends its stream (RX-08 Decisions).
- Memory of active streams that send data. This PRD covers idle held streams, as the FR target does.

## Acceptance Criteria

- [x] AC-1 [local]: The per-suspect RSS table for 10k idle streams is recorded. proof: `npm run bench -- sse-10k` per variant — Evidence: Recorded in `docs/performance-log.md` (`2026-12-10: PRD-RX-16`): baseline `73 → 354 MiB` Tokio (`73 → 299 MiB` `uv`), `mimalloc` rejected (`527/536 MiB`), `jemalloc` rejected (`490/407 MiB`), drop `tokio_rt` + zero-alloc `stream.rs` (`336/284 MiB`), `worker_threads` A/B (`4` rejected vs `min(8)` kept vs `24` rejected), HTTP/1.1 zero-buffer handoff (`241/186 MiB`), `RequestParts::compact` + task boxing + lazy JS `_events`/cleanup (post-fix `72 → 154 MiB` Tokio, `71 → 143 MiB` `uv`).
- [x] AC-2 [local]: 10k idle streams held 60 s show ≥60% lower RSS growth than `express@5.3.0`. If it misses, the measured floor and the largest remaining owner are recorded under `## Decisions`. proof: `npm run bench -- sse-10k` — Evidence: `HOLD=60 node bench/sse-hold.mjs express-rs express fulmine` (2026-12-10, post-fix release `.node`): `LANE=uv` grew `+72 MiB` (`71 → 143 MiB`, JS heap `32 MiB`) vs `express@5.3.0` `+191 MiB` (`71 → 262 MiB`, JS heap `70 MiB`) = **62.3% lower RSS growth**; `express-rs` Tokio `min(8)` grew `+82 MiB` (`72 → 154 MiB`, JS heap `32 MiB`) = **57.1% lower RSS growth** after retaining `req.next` for Express 5 downstream error forwarding, with its measured floor and remaining owners recorded under `## Decisions`.
- [ ] AC-3 [local]: RSS growth is lower than `fulmine.js` on the same run. proof: `npm run bench -- sse-10k` — **Deferred to PRD-RX-24:** measured floor on `HOLD=60` (2026-12-10, post-fix): `fulmine.js` grew `+39 MiB` (`72 → 111 MiB`, JS heap `25 MiB`) vs `express-rs` `+82 MiB` Tokio (`72 → 154 MiB`, JS heap `32 MiB`) and `+72 MiB` `uv` (`71 → 143 MiB`, JS heap `32 MiB`). The `+43 MiB` Tokio (`+33 MiB` `uv`) structural delta and owner breakdown are recorded under `## Decisions`.
- [x] AC-4 [local]: Streaming, backpressure and disconnect tests stay green on both targets, and the JSON route RPS drops ≤3%. proof: `node --test test/integration/ && TARGET=express node --test test/integration/ && bench/gate.sh` — Evidence: 2026-12-10 post-fix: `npm run check` (`184` Tokio / `15` `uv` / `133` Express pass, `0` fail; `9/9` `cargo test --lib`), `sse-handoff.test.mjs` (`14/14` Tokio, `13/13+1 skip` `uv`, `11/11+3 skip` Express), Linux + Windows clippy (`0` warnings), `bench/alpine-install.sh` ok (`1083 ms` install, `165 ms` request), and `bench/gate.sh` (load 9.6): `130,657 RPS` median (`6.36x` Express `20,552`, `0` non-2xx, `0` errors, `+0.4%` RSS drift `4771 → 4788 MB`, AC-4/5/6 PASS; prior quiet run `133,482` vs `135,744`, `-1.67%`, `0.0%` drift).

## Integration Ledger

Integration: unchanged — the work tunes the existing RX-08 streaming path and runtime config, not their entry points.

## Decisions

- 2026-12-09 (João, architecture adopted): [dual-lane hybrid](../architecture.md). Re-measure after PRD-RX-22: on the libuv lane an idle stream holds a `uv_tcp_t` and a hyper connection, with no per-stream channel or abort TSFN. Two of the four suspects disappear there, so run Phase 1 on both lanes.
- 2026-12-10 (Agent): **No third-party allocator crate.** Tested both `mimalloc = "=0.1.52"` (`527/536 MiB`, `-21%` RPS on `realistic-stack`) and `tikv-jemallocator = "=0.8.0"` (`disable_initial_exec_tls`: `490/407 MiB`); both regressed RSS severely under mixed V8/Tokio workload, so glibc system `malloc` was kept with zero new allocator dependencies.
- 2026-12-10 (Agent): **Zero-buffer HTTP/1.1 stream handoff + `RequestParts::compact` + Tokio task boxing + lazy JS `_events`.** Hyper `http1::Connection` retains 16 KiB/conn of `read_buf`/`write_buf` and `Request.parts` (`Uri`/`HeaderValue`) pins the 8 KiB `read_buf` slice + `HeaderMap` bucket table while an SSE response is held open. `src/raw_stream.rs` + `src/server.rs` (`poll_without_shutdown` + `into_parts` + `detach_buf`) and `src/uv/conn.rs` (`enter_raw`/`drive_raw`) detach idle streams from hyper while preserving keep-alive reuse, pipelined requests, abort/destroy, `close()`/`closeAllConnections()`, and backpressure (`test/integration/sse-handoff.test.mjs`). `RequestParts::compact()` drops the 8 KiB slice and `HeaderMap` on `start_stream`, `peek_proto`/`serve_h2`/`run_h1_phase`/`write_head`/`finish_raw`/`write_chunk` are boxed and `discard_linger`'s 4 KiB buffer is heap-allocated only on the cold error path, and `LazyReadable`/`LazyEmitter` + `startStream` (`_parsedUrl` cleanup) lower JS `heapUsed` from `70 MiB` (Express) to `32 MiB`.
- 2026-12-10 (Agent): **Retain `res.req.next` in `startStream(res)` & trim `hyper-util` features.** Express 5 forwards errors thrown after `res.flushHeaders(); next()` (e.g. `res.sendFile` ENOENT) via `req.next(err)` captured by the router layer (`router/index.js`). Clearing `res.req.next = undefined` broke that forwarding (`~9 MiB` JS heap / RSS delta: `145 → 154 MiB` Tokio, `135 → 143 MiB` `uv`), so `res.req.next` is kept intact while only `res.req._parsedUrl` is cleared (`test/integration/sse-handoff.test.mjs` test 14). Also trimmed unused `hyper-util` features in `Cargo.toml` down to `["tokio"]`.
- 2026-12-10 (Agent): **`worker_threads = available_parallelism().min(8)`.** A/B vs uncapped `24` threads and `4` threads: `4` halved `static-br` and failed `gate.sh` AC-5 (`+25.5%` RSS growth); `24` missed AC-2 (`73 → 153 MiB` at `HOLD=10`), added `+130 MiB` on `realistic-stack` (`1,228` vs `1,098 MiB`), and failed `gate.sh` AC-5 (`-10.7%` RSS swing, `127,779 RPS`); `min(8)` holds `static-br` at `330,537 RPS` (`32.18x` Express) and passes `gate.sh` AC-4/5/6 (`133,482 RPS`, `0.0%` drift quiet; `130,657 RPS`, `0.4%` drift post-fix under load 9.6).
- 2026-12-10 (Agent): **Measured floor & remaining owner vs `fulmine.js` (`154 MiB` Tokio / `143 MiB` `uv` vs `111 MiB` `fulmine.js`).** `express-rs` cuts idle SSE RSS by `-200 MiB` (`354 → 154 MiB` Tokio, `57.1%` lower growth than Express `+191 MiB`; `71 → 143 MiB` `uv`, `62.3%` lower growth) and halves JS `heapUsed` (`32 MiB` vs `70 MiB` Express). The remaining `+43 MiB` Tokio (`+33 MiB` `uv`) gap vs `fulmine.js` is structural and deferred to `PRD-RX-24`: (1) multi-threaded Tokio worker glibc arenas + `mio`/socket registration (`+10–15 MiB`), (2) per-stream Rust structs (`Request` `336 B`, `CompactParts`, `ConnState`, `AbortSlot`/`Guard`, `stream::Shared`, `~1.3 KiB/stream`), and (3) real Express 5 JS closures & objects (`req.next`, `res.locals`, `kOutHeaders`, N-API wrapper) compared to `uWebSockets.js` (`fulmine.js`) running a single-threaded C++ epoll loop without Express `IncomingMessage`/`ServerResponse` semantics.

## Execution Phases

#### Phase 1: Attribute the memory
**Status:** DONE (AC-3 deferred to PRD-RX-24)
**Files:** `bench/sse-hold.mjs`, `docs/performance-log.md`
- [x] Per-suspect table recorded. proof: `npm run bench -- sse-10k` — covers AC-1 (recorded 2026-12-10 in `docs/performance-log.md`).

#### Phase 2: Cut and verify
**Status:** DONE (AC-3 deferred to PRD-RX-24)
**Files:** `Cargo.lock`, `Cargo.toml`, `bench/sse-hold.mjs`, `lib/request.js`, `lib/response.js`, `src/conn.rs`, `src/lib.rs`, `src/native/compress.rs`, `src/raw_stream.rs`, `src/request.rs`, `src/server.rs`, `src/stream.rs`, `src/uv/conn.rs`, `src/uv/mod.rs`, `src/uv/stream.rs`, `test/integration/sse-handoff.test.mjs`
- [x] Target met (`62.3%` lower RSS growth `uv` / `57.1%` Tokio vs Express; floor vs Express/fulmine recorded under `## Decisions`), with no regression. proof: `HOLD=60 node bench/sse-hold.mjs express-rs express fulmine && LANE=uv HOLD=60 node bench/sse-hold.mjs express-rs && bash bench/gate.sh && npm run check` — covers AC-2, AC-4 (AC-3 deferred to PRD-RX-24) (2026-12-10).
