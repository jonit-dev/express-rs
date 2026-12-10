# Rust-Backed Express 5 — Roadmap

**Goal:** a drop-in `express@5` replacement. A Rust core (`hyper` + `tokio` + `matchit`, bridged to V8 through `napi` v3) carries the HTTP work. A thin JS shim keeps the Express 5 API. Users change one import line.

**Architecture:** [`../architecture.md`](../architecture.md) — dual-lane hybrid, adopted 2026-12-09 to beat `fulmine.js`.

**Requirements:** [`../functional-requirements.md`](../functional-requirements.md) (FR list, positioning, acceptance benchmarks, conflicts with earlier decisions).

**Name:** `express-rs` (npm, free on 2026-12-09). Repo: https://github.com/jonit-dev/express-rs.

**Ownership:** agents build and decide everything. João touches one step: the npm publish OTP in RX-05.

**Rule for every phase:** a hard verification gate ends each phase. The next phase does not start on a red gate.

## PRD index

| ID | PRD | Driver | Est. effort | Depends on | Gate |
|---|---|---|---|---|---|
| RX-00 | [Repo scaffold and agent guardrails](done/PRD-RX-00-repo-scaffold-and-guardrails.md) | Agent | 15–30 min | None | ✅ DONE 2026-12-09 |
| RX-01 | [Rust↔V8 bridge and go/no-go benchmark](done/PRD-RX-01-rust-v8-bridge-go-no-go.md) | Agent | 2–4 h | RX-00 | ✅ GO 2026-12-09 (6.13x) |
| RX-02 | [Express 5 shim and middleware pipeline](done/PRD-RX-02-express5-shim-middleware.md) | Agent | 4–8 h | RX-01 | ✅ DONE 2026-12-09 |
| RX-03 | [Rust-native hot-path middleware](done/PRD-RX-03-rust-native-hot-path-middleware.md) | Agent | 6–12 h | RX-02 | ✅ DONE 2026-12-09 (static 5.99x, JSON POST 1.97x, CORS+gzip 2.28x) |
| RX-04 | [Express test suite grind](done/PRD-RX-04-express-test-suite-grind.md) | Agent (overnight loop) | 1–2 days | RX-02 (RX-03 for body/static files) | ✅ DONE 2026-12-09 (99.8%) |
| RX-05 | [Packaging, CI and launch assets](PRD-RX-05-packaging-ci-launch.md) | Agent (João: npm OTP only) | 3–6 h | RX-04, RX-07..RX-11 (RX-06 slab deferred) | Prebuilt install on all targets without cargo; `npm run bench` reproducible |
| RX-06 | [Framework GC pressure](PRD-RX-06-framework-gc-pressure.md) | Agent | 4–8 h | RX-02, RX-03, RX-04; Phases 2–3 after RX-08 | ⏸ PARTIAL 2026-12-09: baseline + AC-5 done; slab/pool deferred until after RX-07/08 (see PRD Decisions) |
| RX-07 | [Client disconnect propagation](PRD-RX-07-client-disconnect-propagation.md) | Agent | 2–4 h (Rust guard landed in RX-04) | RX-02 | `res` `close` within 50 ms of abort; same events as Node; 0 TSFNs when unused |
| RX-08 | [Streaming, backpressure and SSE](PRD-RX-08-streaming-backpressure-sse.md) | Agent | 1–2 days | RX-07 | SSE events arrive before `end()`; 1 GiB pipe/upload under 64 MiB RSS; 10k idle streams |
| RX-09 | [Graceful shutdown and server lifecycle](PRD-RX-09-graceful-shutdown-server-lifecycle.md) | Agent | 3–6 h | RX-07 | `close` after drain; non-blocking; `closeAllConnections`; Node timeouts |
| RX-10 | [Types, async context, tracing, supertest](PRD-RX-10-ecosystem-types-async-context-testing.md) | Agent | 4–8 h | RX-07 | `tsc` strict fixture green; ALS and OTel match Node; `supertest(app)` works |
| RX-11 | [Production hardening](PRD-RX-11-production-hardening.md) | Agent | 3–5 h | RX-02 (AC-6 after RX-03) | No panic kills the process; trust proxy and ReDoS parity with Express |
| RX-12 | [Native TLS and HTTP/2](PRD-RX-12-native-tls-http2.md) | Agent | 1–2 days | RX-05, RX-08, RX-09 | HTTPS + h2 via ALPN on the Tokio lane; release matrix builds |
| RX-13 | [Positioning benchmark suite](PRD-RX-13-positioning-benchmark-suite.md) | Agent | 3–6 h | RX-03, RX-08 | `npm run bench`: 4 FR workloads vs express and fulmine.js |
| RX-14 | [Static and compression throughput](PRD-RX-14-static-compression-throughput.md) | Agent | 4–8 h | RX-13 | static-br ≥15x or ceiling recorded |
| RX-15 | [JSON POST throughput and native pre-match](PRD-RX-15-json-post-throughput-native-prematch.md) | Agent | 1–2 days | RX-13 (RX-06 pool) | json-post ≥5x, p99 −50%; compat 1259/1261 holds |
| RX-16 | [SSE per-stream memory](PRD-RX-16-sse-per-stream-memory.md) | Agent | 4–8 h | RX-13 | 10k SSE ≥60% lower RSS or floor recorded |
| RX-17 | [`app.inject()`](PRD-RX-17-app-inject.md) | Agent | 1–2 h | RX-10 | In-memory dispatch, typed |
| RX-18 | [WebSockets](PRD-RX-18-websockets.md) | Agent | 1–2 days | RX-08, RX-09 | `ws` and `socket.io` on the same port |
| RX-19 | [Opt-in native middleware](PRD-RX-19-opt-in-native-middleware.md) | Agent | 1–2 days | RX-08, RX-13, RX-15, RX-23 | Rate limit, cache, multipart; none in benchmarks |
| RX-20 | [Lean request objects and corked writes](PRD-RX-20-lean-request-objects.md) (Layer 4) | Agent | 4–8 h | RX-13 | hello and JSON POST ≥0.6x fulmine; hop share decides RX-21 |
| RX-21 | [libuv lane: spike and core](PRD-RX-21-libuv-lane-spike-and-core.md) (Layer 2) | Agent | 2–4 days | RX-20 (go), RX-15 | One binary on Node 22/24/26 + musl; hello and JSON POST ≥1.0x fulmine |
| RX-22 | [libuv lane: parity and cutover](PRD-RX-22-libuv-lane-parity-and-cutover.md) (Layer 2) | Agent | 2–3 days | RX-21, RX-23, RX-09 | Integration + compat suites green on the lane; default for plain HTTP |
| RX-23 | [Offload pool with batched return](PRD-RX-23-offload-pool-batched-return.md) (Layer 3) | Agent | 1–2 days | RX-21, RX-15 | Native middleware on the lane; CORS + gzip + JSON ≥1.5x fulmine |

## Order

```
RX-00 → RX-01 ──(go/no-go)──→ RX-02 → RX-03 ─┐
                                    ├──────→ RX-04 → RX-06 ─┐
                                    ├─ RX-07 ─┬─ RX-08 ─────┤
                                    │         ├─ RX-09 ─────┼─→ RX-05 (launch) → RX-12
                                    │         └─ RX-10 ─────┤
                                    └─ RX-11 ───────────────┘

```

### Beat-fulmine track (architecture, added 2026-12-09)

```mermaid
flowchart LR
  RX13["RX-13 head-to-head suite"] --> RX20["RX-20 lean objects (L4)"]
  RX13 --> RX15["RX-15 route compiler + tiers (L1)"]
  RX20 -- "go: hop ≥15% of JS time" --> RX21["RX-21 libuv lane core (L2)"]
  RX15 --> RX21
  RX21 --> RX23["RX-23 offload pool (L3)"]
  RX21 --> RX22["RX-22 lane parity + cutover"]
  RX23 --> RX22
  RX09["RX-09 shutdown"] --> RX22
  RX22 --> RX14["RX-14 static"]
  RX22 --> RX16["RX-16 SSE memory"]
  RX22 --> RX18["RX-18 WebSockets"]
  RX23 --> RX19["RX-19 opt-in native middleware"]
  RX10["RX-10"] --> RX17["RX-17 app.inject()"]
```

RX-13..RX-19 come from the functional requirements doc. RX-20..RX-23 come from the architecture doc. RX-20 and RX-15 touch `lib/request.js`, so they run in sequence. RX-21 starts only on RX-20's "go" (the thread hop is ≥15% of JS-thread time after the lean-object fixes).

RX-04 can start after RX-02 on routing/req/res files. Body-parser and static test files wait for RX-03. RX-06 runs after RX-04 so it has a compat baseline, and before RX-05 so the README numbers are final.

RX-07..RX-11 (added 2026-12-09) are the production basics. Launch order inside them: RX-07 → RX-08 → RX-09 → RX-10, RX-11 in parallel. RX-07, RX-09 and RX-10 can run in parallel with RX-03/RX-04. They touch `lib/response.js` and `src/server.rs` too, so run them in sequence, not as parallel lanes. RX-08 and RX-03 both touch compression; whichever lands second owns the SSE flush.

## Backlog (not PRDs yet)

Each item needs a demand signal or a measured gap first. Reasons recorded 2026-12-09:

| Item | Why not now | Revisit when |
|---|---|---|
| ~~Native Rust multipart parser~~ → RX-19 (2026-12-09, FR-4.4) | After RX-08, `busboy`/`multer` stream uploads to disk with bounded V8 memory. A native parser is a new API, not drop-in. | A profile shows multipart parsing as a top cost. |
| ~~WebSockets~~ → RX-18 (2026-12-09, FR-4.2) | `ws` and `socket.io` need `server.on('upgrade', (req, socket, head))` with a Node `Duplex` socket. A Rust-native WS API is not drop-in. | After RX-05. Decide between an `upgrade` socket facade and a native API. |
| ~~Native rate limiting~~ → RX-19 (2026-12-09, FR-3.4) | YAGNI (also rejected in RX-06). Users already run `express-rate-limit` or limit at the proxy. | Users ask for it. |
| ~~Native response cache~~ → RX-19 (2026-12-09, FR-3.4) | Cache invalidation is app semantics. AGENTS.md rule 3 bans response caches in benchmark routes, so it adds no honest speed claim. | Users ask for it. |
| Custom `httparse` parser on the libuv lane | hyper on libuv keeps a hardened parser (request smuggling). | RX-21 AC-5 shows hyper's dispatcher as a top cost. |
| `sonic-rs` JSON parsing into JS objects | Building objects through napi is slower than V8's `JSON.parse`. Rust parsing helps only when it rejects without waking V8, which needs a schema API (not drop-in). | Users ask for native schema validation. |
| Constant-handler compile (`res.json({ ok: true })` answered with no JS) | Needs handler source analysis. Helps health checks only. Banned from benchmark routes (AGENTS.md rule 3). | Users ask for it. |
| `io_uring` runtime | Neither `monoio` nor `tokio-uring` runs hyper's I/O traits without an adapter. The libuv lane already removes the hop. | A profile shows syscalls as a top cost. |
| Multi-isolate lane (`worker_threads`, each with a libuv lane, `SO_REUSEPORT`) | Multi-core JS in one process. fulmine's `cluster: 'auto'` already scales JS across cores, so this is a memory win, not a speed win. | After RX-22, if the RX-13 equal-core row shows RPS per GiB below fulmine's cluster. |
| HAProxy PROXY protocol | Most proxies send `X-Forwarded-For`, which Express already handles (RX-11). | A user runs behind a TCP-only load balancer. |

## Human touchpoints

| When | Action |
|---|---|
| RX-05 publish | João enters the npm OTP. Everything else, including the go/no-go call, is an agent decision recorded under `## Decisions` in the owning PRD. |

The source roadmap assigned human reviews at RX-00, RX-01 and RX-02/03. Each one is now a written, testable gate (pin check, honest-benchmark rules in `bench/gate.sh`, the lazy-FFI counter in RX-02 AC-5) that an agent can run.

## Risks found while writing these PRDs

- ⚠️ **Version pins are unverified.** The source roadmap pins `napi 3.16.3`, `napi-derive 3.7.2`, `napi-build 2.7.0`, `hyper 1.13.1`, `express 5.3.0`. These versions are newer than the planning agent's knowledge. RX-00 checks each one against crates.io/npm before the lock.
- ⚠️ **The Express test suite depends on `http.createServer(app)`.** `supertest` calls `request(app)`, which wraps `app` as a Node request listener. A Rust socket owner cannot be that listener. RX-04 must add a supertest adapter that boots `app.listen(0)` and passes the URL. Otherwise 0% of the suite runs.
- ⚠️ **`ultimate-express` already exists** (uWebSockets.js core, Express-compatible, claims ~5–9x). The differentiators must be HTTP/2, Rust-native middleware and a pure-npm prebuilt install. RX-05 benchmarks against it on purpose.
- ⚠️ **Per-request `ThreadsafeFunction` calls are the likely bottleneck.** RX-01 must profile the FFI boundary before it accepts a sub-3x result.
- ⚠️ **RX-06 pooling and slab ids can leak data across requests.** Users keep `req`/`res` after the response ends. RX-06 rejects pooling of user-visible objects and adds generation ids plus a cross-request leak test (AC-3). Framework GC can approach zero, but user handler GC cannot while handlers run on V8. Expected RPS gain is small (GC is 2.1% of CPU today).
- ⚠️ **hyper may not report an HTTP/1 client close while a handler runs.** RX-07 Phase 1 spikes this first and has a fallback (poll the read half for EOF).
- ⚠️ **Streaming must not slow the buffered path.** RX-08 keeps the one-shot `reply()` and gates on ≤3% RPS loss.
- ⚠️ **"10x–20x" is a headline, not a gate.** Only routes that never enter JS (static, CORS preflight) can reach it. The README reports measured numbers per workload.

## Location note

These PRDs moved from `rpg-api/docs/PRDs/active/rust-express/` into this repo at RX-00 (2026-12-09).
