# express-rs — Target Architecture: Dual-Lane Hybrid

**Status:** target, adopted 2026-12-09 (João). Today's code is the Tokio lane only (RX-01..RX-11).
**Goal:** beat `fulmine.js` (µWebSockets.js). Match it on JS-handled routes. Beat it on CPU-heavy work, multi-core scaling, install and crash safety.
**Requirements:** [functional-requirements.md](functional-requirements.md) · **Plan:** [PRDs/ROADMAP.md](PRDs/ROADMAP.md)

## Why we change

Local head-to-head, 2026-12-09 (Ryzen 9 5900X, Node 24.22.1, one process per server, `oha -c 100 -z 8s`, load 17–32, noisy):

| Workload | fulmine.js vs Express | express-rs vs Express | express-rs / fulmine |
|---|---|---|---|
| hello `GET /users/:id?q=x` | 4.38x | 1.69x | ❌ 0.39x |
| JSON POST echo | 3.69x | 1.55x | ❌ 0.42x |
| CORS + gzip + JSON | 2.46x | 2.40x | ⚠️ 0.97x |
| static 3 KB | 4.55x | 6.43x | ✅ 1.41x |

fulmine spends about 12.7 µs per hello request, express-rs about 33 µs. Two causes, not yet split by a profile:

1. **The thread hop.** Today every JS-handled request goes Tokio worker → `ThreadsafeFunction` → libuv wake → JS → channel → Tokio write. µWS calls V8 on the same thread, with no hop.
2. **The objects we build.** `req`/`res` are Node `IncomingMessage`/`ServerResponse` facades with stream state, and the real `express@5.3.0` walks its layer stack for every request. fulmine builds no streams, no headers object and no parsed query unless they are read, and it matches routes in C++.

Cause 2 is lane-independent and cheaper to fix, so it goes first (RX-20). Its profile also gives the hop cost, which is the go/no-go input for the reactor (RX-21).

## The four layers

```mermaid
flowchart TD
  L["app.listen()"] --> C["Layer 1: route compiler (RX-15)<br/>one matchit table + precomputed chain per route<br/>tier 0: no JS · tier 1: JS · tier 2: offload, then JS"]
  C --> P["plain HTTP/1.1 listener"]
  C --> T["TLS / HTTP/2 listener"]
  P --> UV["Layer 2: libuv lane (RX-21, RX-22)<br/>hyper http1 polled on Node's libuv thread<br/>JS on the same stack, no hop"]
  T --> TK["Layer 2: Tokio lane (today's code, RX-12)<br/>hyper on Tokio workers<br/>JS through a batched TSFN (RX-23)"]
  UV --> OFF["Layer 3: Tokio offload pool (RX-23)<br/>compression, file reads, body buffering, TLS<br/>results in batches, one uv_async wake"]
  TK --> OFF
  UV --> JS["Layer 4: lean JS objects (RX-20, RX-06)<br/>u32 slab ids, one hidden class, lazy streams,<br/>corked writes, no public object reuse"]
  TK --> JS
  OFF --> JS
```

### Layer 1 — route compiler at `listen()` (RX-15)

Freeze the Express route and middleware graph at `listen()`. Compile eligible routes into one `matchit` table with the chain of layers in front of each route. Use fulmine's eligibility rules: plain paths or whole-segment params, no later route in the same router that can match the same path, registered case only. Everything else falls back to the Express layer walk, chosen once per route at `listen()`.

Each compiled route gets a tier:

- **Tier 0, no JS:** `express.static()`, CORS preflight, 404 for an unmatched path with no catch-all, and the opt-in native rate limit and cache (RX-19).
- **Tier 1, JS on the same stack:** an ordinary handler with no heavy native middleware.
- **Tier 2, offload then JS:** a large body, compression, a file read or a multipart stream. The heavy part runs on Tokio, and the handler runs on the JS thread after it.

### Layer 2 — two lanes, chosen per listener

- **libuv lane (new, plain HTTP/1.1):** sockets live on Node's own libuv loop (`napi_get_uv_event_loop`). Read callbacks run on the V8 thread. hyper's `http1` connection is polled from those callbacks through a small libuv-backed `hyper::rt::Read`/`Write` adapter. The JS handler runs synchronously inside the request poll, under a handle scope and `napi_make_callback`, so `AsyncLocalStorage` holds (FR-1.5). No TSFN, no channel, no context switch.
- **Tokio lane (today's code):** TLS (`rustls`) and HTTP/2. Crypto and h2 framing cost more than the hop, so the hop stays there, batched (RX-23).

The lane is not a user option. `lib/lane.js` decides it when the server is built: a plain HTTP/1.1 listener uses the libuv lane when `os.availableParallelism() <= 1` and the app mounts no native static or compression layer; every other case uses the Tokio lane (RX-22, D13). TLS and HTTP/2 always take the Tokio lane. The libuv lane passes the full compat suite (1259/1261) and every integration test; the measured crossover is in PRD-RX-22. Tests force a lane with the internal `Symbol.for('express-rs.lane')` on the app.

### Layer 3 — Tokio offload pool (RX-23)

A Tokio pool of `cores - 1` threads does the CPU-heavy work that blocks µWS on its one thread: gzip/brotli, static file reads, body buffering and size/depth limits, multipart streaming, TLS. A finished task pushes its slab id into a lock-free queue. One `uv_async_send` per batch wakes the JS thread, which drains the queue.

### Layer 4 — lean JS objects (RX-20, RX-06)

- `u32` slab ids instead of napi `External` objects (RX-06 Phase 2).
- `req`/`res` built with one stable property order (one V8 hidden class). Stream state is created only when the app reads the body, pipes or calls `write()`. Headers, query and cookies stay in Rust until read (RX-02 lazy FFI).
- Corked writes: status line, headers and body go out in one buffer and one write per tick.
- **No reuse of public `req`/`res` objects.** Users keep them after the response (`setTimeout(() => req.ip)`), so reuse would show one request's data in another (FR doc conflict C2).

## Where we differ from the proposal (2026-12-09 review)

| Proposal | Our call | Reason |
|---|---|---|
| Custom `httparse` HTTP/1.1 state machine on the libuv thread | **hyper `http1` polled on libuv** | hyper is runtime-agnostic and already hardened against request smuggling (CL/TE conflicts, chunked edge cases, header limits). A new parser is a security boundary we would have to prove again. Fall back to `httparse` only if the RX-21 profile shows hyper's dispatcher as a top cost. |
| Pooled JS `req`/`res` wrappers, reset on `res.end()` | **Stable shapes, no reuse** | Cross-request data leak (C2). fulmine's speed comes from objects it does not build, not from reuse. GC is about 2% of CPU today. |
| `sonic-rs` SIMD JSON for bodies over 4 KB | **Rust buffers and limits, V8 parses** | Building a JS object graph through napi calls is slower than V8's `JSON.parse`. Rust parsing wins only when it rejects without waking V8, and that needs a schema API, which is not drop-in. Kept as a backlog item. |
| Tier 0 static runs on the libuv thread | **Accepted, with the trade written down** | On the libuv lane, socket reads and writes for plain HTTP run on one thread, as in µWS. The static row drops from 1.41x toward about 1.0x fulmine. File reads and compression stay on Tokio. TLS and h2 keep multi-core I/O on the Tokio lane. |
| Pre-baked constant handlers (`res.json({ ok: true })`) | **Backlog, P3** | Needs handler source analysis (fulmine uses `acorn`). It helps health checks only. AGENTS.md rule 3 bans it from benchmark routes, so it moves no published number. |
| `io_uring` (`monoio`, `tokio-uring`) | **Backlog** | Neither runs hyper's Tokio I/O traits without an adapter. The libuv lane already removes the hop. Revisit if a profile shows syscalls as a top cost. |
| Native `DB → JSON` handlers | **Rejected** | A new API with lock-in. Not drop-in. |

## Risks the RX-21 spike must retire first

- ⚠️ **libuv ABI.** The addon calls `uv_*` functions exported by the `node` binary. µWS ships one binary per Node ABI (`uws_linux_x64_127/137/147.node`). We must keep one binary per platform. Gate: the same `.node` runs on Node 22, 24 and 26.
- ⚠️ **Windows linking.** `uv_*` symbols must resolve from `node.exe` through the napi-rs import library. Gate: the `win32-x64` matrix job (RX-05).
- ⚠️ **Panics in `extern "C"` callbacks abort the process.** `#[napi(catch_unwind)]` does not cover libuv callbacks. Every callback needs its own `catch_unwind` (FR-5.2, RX-11 rules).
- ⚠️ **Two lanes, one behavior.** Disconnect (RX-07), streaming and backpressure (RX-08), shutdown (RX-09) and panic isolation (RX-11) must pass on both lanes. RX-22 runs the integration suite per lane.
- ⚠️ **Single-thread I/O.** The libuv lane gives up multi-core socket I/O for plain HTTP. It wins only if the hop costs more than that loss on JS-heavy apps. RX-21 measures both.

## Realistic targets (single process each, same run)

| Workload class | Target vs fulmine.js | Owner |
|---|---|---|
| hello, JSON POST (JS-handled) | ≥0.9x after RX-20, ≥1.0x after RX-21/RX-22 | RX-20, RX-21 |
| 1,000-route table | ≥1.0x | RX-15 |
| CORS + compression + JSON, large bodies | ≥1.5x | RX-23 |
| TLS | ≥1.5x at 4+ cores | RX-12 |
| static | ≥1.0x on the libuv lane (1.41x today on the Tokio lane) | RX-14 |
| Alpine install, crash safety | Works vs fails (verified: fulmine installs µWS from git and ships no musl binary) | RX-05, RX-11 |

"2x fulmine on every row" is not a target. On JS-handled routes both servers run the same V8 code, so parity is the ceiling.

## PRD map

| Layer | PRDs |
|---|---|
| Measurement | RX-13 (head-to-head suite with fulmine.js, equal-core row, binary isolation) |
| 1 Route compiler | RX-15 |
| 2 libuv lane | RX-21 (spike + core lane), RX-22 (behavior parity + cutover) |
| 2 Tokio lane | RX-12 (TLS, h2), existing RX-01..RX-11 code |
| 3 Offload pool | RX-23, plus RX-03 native middleware and RX-14 static |
| 4 Lean objects | RX-20, RX-06 (slab) |
| Memory | RX-16 |
| Ecosystem on both lanes | RX-17, RX-18, RX-19 |
