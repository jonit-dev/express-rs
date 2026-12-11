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
- **Tier 0b (Wave 7 horizon, RX-25/RX-26), native-lowered JS:** pure, closure-free JS handlers behind native-only middleware lowered via `oxc` → native Rust IR (and optionally Cranelift JIT) onto the multi-core Tokio pool, with pre-commit `DEOPT` fallback to V8.
- **Tier 1, JS on the same stack:** an ordinary handler with no heavy native middleware.
- **Tier 2, offload then JS:** a large body, compression, a file read or a multipart stream. The heavy part runs on Tokio, and the handler runs on the JS thread after it.

### Layer 2 — two lanes, chosen per listener

- **libuv lane (new, plain HTTP/1.1):** sockets live on Node's own libuv loop (`napi_get_uv_event_loop`). Read callbacks run on the V8 thread. hyper's `http1` connection is polled from those callbacks through a small libuv-backed `hyper::rt::Read`/`Write` adapter. The JS handler runs synchronously inside the request poll, under a handle scope and `napi_make_callback`, so `AsyncLocalStorage` holds (FR-1.5). No TSFN, no channel, no context switch.
- **Tokio lane (today's code):** TLS (`rustls`) and HTTP/2. Crypto and h2 framing cost more than the hop, so the hop stays there, batched (RX-23).

The lane is not a user option. The listener type decides it. The libuv lane becomes the plain-HTTP default only after it passes the full compat suite and every integration test (RX-22). Until then the Tokio lane serves everything.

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
| `sonic-rs` SIMD JSON for bodies over 4 KB | **Rust buffers and limits, V8 parses** | Building a JS object graph through napi calls is slower than V8's `JSON.parse`. Rust parsing wins only when it rejects without waking V8, and that needs a schema API, which is not drop-in. Kept as a backlog item. Exception: Wave 7 route lowering (RX-25) keeps `req.body` entirely in Rust without constructing V8 objects, where Rust JSON parsing wins. |
| Tier 0 static runs on the libuv thread | **Accepted, with the trade written down** | On the libuv lane, socket reads and writes for plain HTTP run on one thread, as in µWS. The static row drops from 1.41x toward about 1.0x fulmine. File reads and compression stay on Tokio. TLS and h2 keep multi-core I/O on the Tokio lane. |
| Pre-baked constant handlers (`res.json({ ok: true })`) | **Backlog, P3** | Needs handler source analysis (fulmine uses `acorn`). It helps health checks only. AGENTS.md rule 3 bans it from benchmark routes, so it moves no published number. General-purpose route lowering (RX-25/RX-26) is different: it parses inputs and serializes fresh responses per request, so it satisfies AGENTS.md rule 3. |
| `io_uring` (`monoio`, `tokio-uring`) | **Backlog** | Neither runs hyper's Tokio I/O traits without an adapter. The libuv lane already removes the hop. Revisit if a profile shows syscalls as a top cost. |
| Native `DB → JSON` handlers | **Rejected** | A new API with lock-in. Not drop-in. |

## Risks the RX-21 spike must retire first

- ⚠️ **libuv ABI.** The addon calls `uv_*` functions exported by the `node` binary. µWS ships one binary per Node ABI (`uws_linux_x64_127/137/147.node`). We must keep one binary per platform. Gate: the same `.node` runs on Node 22, 24 and 26.
- ⚠️ **Windows linking.** `uv_*` symbols must resolve from `node.exe` through the napi-rs import library. Gate: the `win32-x64` matrix job (RX-05).
- ⚠️ **Panics in `extern "C"` callbacks abort the process.** `#[napi(catch_unwind)]` does not cover libuv callbacks. Every callback needs its own `catch_unwind` (FR-5.2, RX-11 rules).
- ⚠️ **Two lanes, one behavior.** Disconnect (RX-07), streaming and backpressure (RX-08), shutdown (RX-09) and panic isolation (RX-11) must pass on both lanes. RX-22 runs the integration suite per lane.
- ⚠️ **Single-thread I/O.** The libuv lane gives up multi-core socket I/O for plain HTTP. It wins only if the hop costs more than that loss on JS-heavy apps. RX-21 measures both.

## Realistic targets (single process each, same run)

Measured column: official suite 2026-12-11 (`bench/results/20261211-164010-workloads-42f952a.json`), one process per server, `oha -c 100 -z 8s -w`, median of 3 interleaved runs, load 15.3.

| Workload class | Target vs fulmine.js | Measured 2026-12-11 | Owner |
|---|---|---|---|
| Closure-free route lowered to Rust (`hello-pure`, `routes-pure`) | ≥2.0x | **4.24x / 6.41x** | RX-25 |
| static file, br and gzip (native, frozen per file) | ≥2.0x | **22.29x / 15.42x** | RX-14 |
| CORS + compression + JSON, 40-item body (`api`) | ≥2.0x | 1.95x (open) | RX-23, RX-29 |
| JSON POST at 4 cores (`json-post@4c`) | ≥2.0x | 1.84x (open) | RX-15, RX-29 |
| hello, JSON POST on one core (JS-handled) | ≥0.9x | hello **0.93x**, json-post@1c 0.50x (open) | RX-20, RX-21 |
| 1,000-route table | ≥1.0x | **1.15x** | RX-15, RX-34 |
| realistic-stack (npm middleware in JS) | ≥1.0x | **1.05x** | RX-19 |
| TLS | ≥1.5x at 4+ cores | not measured | RX-12 |
| Alpine install, crash safety | Works vs fails (verified: fulmine installs µWS from git and ships no musl binary) | verified | RX-05, RX-11 |

2x is the floor for a row only while the request can leave V8: a lowered closure-free route or a native static file never enters the isolate, so it answers in Rust at 0.5 to 0.6 ms p99 against fulmine's 2 to 10 ms. A request that runs user JS runs the same V8 code as fulmine, so that class's ceiling is parity plus whatever the native middleware takes off the JS thread: `api` and `json-post@4c` are the 2x targets there, both bound by `JSON.stringify` (46% of the api JS thread, shared with fulmine) plus the napi bridge (22%). 2x on *every* row is not a target and never was; 2x on every row whose work can leave V8 is, and four rows meet it today.

Measured limits of the two open rows (2026-12-11): on `api`, `JSON.stringify` of the row's own payload costs **11.9 us of the row's 21.0 us V8-thread time** (`res.json({id, items})` 42-45k RPS against 97-117k for the same 2248-byte body precomputed, same headers), and fulmine pays the same stringify: the row's ceiling is about 3.7x, and the remaining `reply` crossing (3.6 us) is napi marshaling that three measured attempts could not cut (see the performance log). A later suite run at load 19.8 (`bench/results/20261211-174753-workloads-f1955d9.json`) reproduced the ratios inside the harness spread: hello-pure 4.10x, routes-pure 5.29x, static-br 22.72x, static-gzip 15.76x, api 1.96x, json-post@4c 1.65x, hello 1.07x, routes-1000 1.18x, realistic-stack 0.98x.

## Horizon (Wave 7, post-launch): Beating Go on JS routes

**Epic:** [PRDs/EPIC-beat-go-js-routes.md](PRDs/EPIC-beat-go-js-routes.md) (post-launch research and engineering track; does not block Waves 1–6 or RX-05).

While a route executes inside V8, parity with `fulmine.js` is the ceiling and Go `net/http` wins on CPU-per-request: V8 emits runtime type guards and chases heap-allocated pointers, while Go lays out static structs on the stack. Beating Go without shims or user code rewrites requires leaving V8 for eligible routes and cutting boundary and single-core costs for everything else:

```mermaid
flowchart TD
  L2["app.listen() Wave 7 analyzer"] -->|"closure-free + native chain"| T0B["Tier 0b: Tokio multi-core<br/>oxc AST -> Rust IR (RX-25)<br/>+ optional Cranelift JIT (RX-26)"]
  L2 -->|"closures, npm, JS middleware"| V8P["V8 Fast Path"]
  T0B -->|"pre-commit DEOPT"| V8P
  V8P --> ABI["Flat Binary ABI (RX-27)<br/>ArrayBuffer / SharedArrayBuffer"]
  ABI --> ISO["Single libuv lane (default)<br/>or opt-in worker_threads + SO_REUSEPORT (RX-28)"]
  ISO --> POOL["Shared Tokio offload pool (RX-23)"]
```

| Lever | Zero code changes? | Target | Key risk / caveat |
|---|---|---|---|
| **RX-25** Oxc + native Rust IR | Yes | Simple-to-medium closure-free JS routes beat Go on CPU/req via zero-GC Tokio execution + Rust JSON | `fn.toString()` sees no closures; must bail out on free vars/JS middleware and `DEOPT` pre-commit on unexpected runtime shapes |
| **RX-26** Cranelift JIT *(conditional)* | Yes | Native x86_64/ARM64 machine code if RX-25 IR dispatch ≥15% of CPU or misses Go | Must fall back silently to RX-25 IR when `PROT_EXEC`/`MAP_JIT` is denied; ~3 MiB cdylib size budget |
| **RX-27** Flat Binary ABI | Yes | Cut napi per-field marshaling overhead on routes that must stay in V8 | Preserve lazy FFI (Rule 2) and retained-`req` lifetime isolation across slots |
| **RX-28** Multi-isolate `worker_threads` | **Opt-in** (`workers: 'auto'`) | Multi-core V8 scaling sharing one Tokio pool (`SO_REUSEPORT` on Linux/macOS) | Transparent isolate cloning cannot transfer live JS closures/DB pools, so multi-isolate must be opt-in |

Where the physics wall remains honest: simple-to-medium closure-free JS routes (validation, auth header checks, routing, JSON shaping) are beatable against Go `net/http` with zero user code changes. Arbitrary dynamic JS business logic (closures, npm trees, heavy object mutation) cannot beat compiled Go on single-request CPU while running in V8; RX-27 and RX-28 minimize FFI tax and match multi-core throughput scaling.

## PRD map

| Layer | PRDs |
|---|---|
| Measurement | RX-13 (head-to-head suite with fulmine.js, equal-core row, binary isolation) |
| 1 Route compiler | RX-15 |
| 1b Route lowering (Wave 7) | [EPIC-beat-go-js-routes](PRDs/EPIC-beat-go-js-routes.md): RX-25 (`oxc` + native IR), RX-26 (Cranelift JIT, conditional) |
| 2 libuv lane | RX-21 (spike + core lane), RX-22 (behavior parity + cutover) |
| 2 Tokio lane | RX-12 (TLS, h2), existing RX-01..RX-11 code |
| 2b/4b V8 fast path (Wave 7) | RX-27 (flat binary ABI), RX-28 (multi-isolate worker pool, opt-in) |
| 3 Offload pool | RX-23, plus RX-03 native middleware and RX-14 static |
| 4 Lean objects | RX-20, RX-06 (slab) |
| Memory | RX-16 |
| Ecosystem on both lanes | RX-17, RX-18, RX-19 |
