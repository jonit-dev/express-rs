# express-rs — Functional Requirements

**Source:** João, 2026-12-09 (value proposition, FR list and acceptance benchmarks).
**Delivery plan:** [`PRDs/ROADMAP.md`](PRDs/ROADMAP.md). Each FR below names the PRD that owns it.
**Status legend:** ✅ done with evidence · 🟡 owned by an open PRD · ⚠️ conflicts with an earlier recorded decision (see the [Conflicts](#conflicts-with-earlier-decisions) section).

## Value proposition and positioning

**One-liner:** *A 1-line drop-in Express 5 replacement powered by a multi-threaded Rust engine—giving Node.js apps 10x+ throughput, flat p99 latency, and Alpine-ready npm installs without rewriting code or fighting C++ segfaults.*

> ⚠️ **Measured today (2026-12-09, one desktop):** a full Express app serves about 1.7x the RPS of `express@5.3.0`. Static files are 5.99x, JSON POST is 1.97x and CORS + gzip is 2.28x (RX-03). "10x+" is a target, not a fact yet. The [acceptance benchmarks](#acceptance-benchmarks-proof-of-positioning) are the gate. Public copy uses only measured numbers (AGENTS.md rule 3).

**The strategic wedge:** you sit at the exact intersection nobody owns: **Fulmine.js's zero-rewrite Express 5 UX** + **Encore.ts's multi-threaded Rust runtime** + **zero-friction `napi-rs` packaging**.

- **For AI coding agents:** Express is the most heavily trained backend API in existence. Agents write it with near-zero hallucinations. A 1-line import swap turns every agent-generated Express app into a Rust-accelerated service.
- **Against `fulmine.js` / `ultimate-express` (`uWebSockets.js`):** win on **packaging** (standard npm install, works on Alpine/Docker `musl` with no `git` or `glibc 2.38+` requirement), **multi-core scaling** (TLS, compression, JSON parsing and static I/O run on Tokio worker threads instead of blocking Node's event loop), and **safety** (Rust panics become catchable JS errors instead of process-killing C++ segfaults).
- **Against `Encore.ts` / `Perry`:** **zero framework lock-in** and **zero runtime migration**. Standard Node.js, standard `package.json`, 100% of the npm ecosystem intact.

Competitor facts (checked 2026-12-09): `fulmine.js` 5.34.4 ("Drop-in Express 5 replacement on uWebSockets.js, up to 17x faster"), `ultimate-express` 2.2.4. ✅ fulmine installs `uWebSockets.js` from GitHub (`github:uNetworking/uWebSockets.js#v20.72.0`), so `npm i` needs `git`. ✅ Its install ships only glibc binaries, one per Node ABI (`uws_linux_x64_127/137/147.node`), no musl. The "glibc 2.38+" claim is unverified.

**Goal (João, 2026-12-09): beat `fulmine.js`.** Target architecture: [architecture.md](architecture.md) (dual-lane hybrid). Local head-to-head, same run, one process each: hello 0.39x, JSON POST 0.42x, CORS + gzip + JSON 0.97x, static 1.41x of fulmine. Realistic targets per workload class are in the architecture doc. On JS-handled routes parity is the ceiling, because both servers run the same V8 code.

**Owner goal (João, 2026-12-11): 2x `fulmine.js`.** Measured the same run (2026-12-11, `bench/results/20261211-164010-workloads-42f952a.json`): 4.24x and 6.41x on closure-free routes lowered to Rust (RX-25), 22.3x and 15.4x on static files, 1.95x on CORS + gzip + JSON, 1.84x on JSON POST at 4 cores; 1.15x on 1,000 routes, 1.05x realistic stack, 0.93x hello, 0.50x JSON POST on one core. 2x holds for every row whose request can leave V8; `api` and `json-post@4c` are the open 2x targets and both are `JSON.stringify`-bound on the V8 thread.

## Functional requirements

### 1. Drop-in Express 5 compatibility (the adoption hook)

| ID | Requirement | Owner | Status |
|---|---|---|---|
| FR-1.1 | **1-line import swap.** Replacing `import express from 'express'` with `import express from 'express-rs'` runs existing Express 5 apps without code changes. | RX-02 | ✅ |
| FR-1.2 | **Full routing and middleware semantics.** `app.get/post/put/delete/patch/all/use`, nested `express.Router()`, `req.baseUrl`/`req.originalUrl` rewriting, `next()`, `next('route')`, and Express 5 async/promise error forwarding to `(err, req, res, next)`. | RX-02 | ✅ |
| FR-1.3 | **Official test suite oracle.** Pass ≥90% of the official `expressjs/express` v5 test suite (excluding Node `http.Server` raw socket internals) and publish the pass/fail matrix. | RX-04 (rate), RX-05 (publish) | ✅ 1259/1261 (99.8%); publish 🟡 |
| FR-1.4 | **TypeScript and ecosystem parity.** Export strict `@types/express` v5-compatible definitions, so `helmet`, `cookie-parser`, `passport` and `morgan` compile and run without type hacks. | RX-10 | 🟡 |
| FR-1.5 | **`AsyncLocalStorage` preservation** across the Rust `ThreadsafeFunction` boundary, so OpenTelemetry, Datadog, Sentry and Pino request loggers work out of the box. | RX-10 | 🟡 |
| FR-1.6 | **Testing adapter.** `app.inject()` (in-memory request dispatch) and a `supertest`-compatible interface, so existing test suites run unchanged. | RX-10 (supertest), **RX-17** (`app.inject()`) | 🟡 ⚠️ C3 |

### 2. Multi-threaded Rust core and zero-GC framework overhead (the performance moat)

| ID | Requirement | Owner | Status |
|---|---|---|---|
| FR-2.1 | **Native network stack.** TCP accept loops, HTTP/1.1, HTTP/2 and TLS (`rustls`) in a multi-threaded `tokio` + `hyper` runtime, decoupled from Node's event loop. | RX-01 (HTTP/1.1 ✅), RX-12 (TLS, HTTP/2), RX-21/RX-22 (libuv lane) | 🟡 ⚠️ C6 |
| FR-2.2 | **Native radix routing.** Compile route tables into a Rust `matchit` radix tree (Express 5 `path-to-regexp` v8 semantics, ReDoS-safe), so route matching runs in Rust before V8 is invoked. | **RX-15** | 🟡 ⚠️ C1 |
| FR-2.3 | **Slab handles and pooled JS wrappers.** Track active requests by `u32` slab ids in Rust (no `napi` `External` finalizers). Reuse pooled JS `req`/`res` wrappers to remove framework GC spikes. | RX-06 | 🟡 ⚠️ C2 |
| FR-2.4 | **Lazy FFI hydration.** Headers, query strings, cookies and raw bodies stay in Rust memory until a handler reads them. | RX-02 (AC-5 counter), AGENTS.md rule 2 | ✅ |

### 3. Zero-JS hot-path middleware (where 10x–20x happens)

| ID | Requirement | Owner | Status |
|---|---|---|---|
| FR-3.1 | **Native `express.static()`.** Serve files from Rust (`tokio::fs`) with MIME detection, `ETag`, `Last-Modified` and `304 Not Modified`, with 0 bytes allocated in V8. | RX-03; speed target **RX-14** | ✅ (5.99x); target 🟡 |
| FR-3.2 | **Native body parsing.** `express.json()` and `express.urlencoded()` buffer, enforce size and depth limits (`CVE-2024-45590`) and parse on Rust worker threads. | RX-03 (AC-7 depth limit ✅), RX-11 AC-6 | 🟡 |
| FR-3.3 | **Native `cors` and `compression`.** `OPTIONS` preflights and Gzip/Brotli in the `hyper` service layer. | RX-03; speed target **RX-14** | ✅ (2.28x); target 🟡 |
| FR-3.4 | **Off-heap rate limiting and response caching.** Opt-in Rust-native sliding-window rate limiters and hot-route response caches that absorb spikes without waking V8. | **RX-19** | 🟡 ⚠️ C4 |

### 4. Production streaming, real-time and ops (what separates demos from prod)

| ID | Requirement | Owner | Status |
|---|---|---|---|
| FR-4.1 | **Backpressure-safe streaming.** `res.write()`, `res.flush()` and piped Node streams with strict TCP backpressure between `hyper` and V8. | RX-08 | ✅ |
| FR-4.2 | **First-class SSE and WebSockets.** Zero-buffering SSE (LLM/AI streaming) and built-in `tokio-tungstenite` WebSockets on the same port. | RX-08 (SSE ✅), **RX-18** (WebSockets) | 🟡 |
| FR-4.3 | **Instant disconnect propagation.** `res.on('close')` fires and `req.aborted` is set at once when a client drops mid-request or mid-stream. | RX-07 | ✅ |
| FR-4.4 | **Streaming multipart uploads.** A native Rust `multipart/form-data` parser that streams uploads to disk or S3 without buffering in V8. | **RX-19** | 🟡 ⚠️ C4 |
| FR-4.5 | **Graceful shutdown and proxy support.** `server.close()` drains connections on `SIGTERM`/`SIGINT`. `app.set('trust proxy', ...)` parses `X-Forwarded-For` and `X-Forwarded-Proto` like Express. | RX-09 (shutdown), RX-11 AC-5 (trust proxy) | 🟡 |

### 5. Packaging and safety (the `uWebSockets.js` killer)

| ID | Requirement | Owner | Status |
|---|---|---|---|
| FR-5.1 | **Zero-toolchain install.** Prebuilt `.node` binaries through `napi-rs` optional npm packages for `linux-x64-gnu`, `linux-arm64-gnu`, `linux-x64-musl`, `linux-arm64-musl`, `darwin-arm64`, `darwin-x64` and `win32-x64`. No `cargo`, no `git`, no `node-gyp`. | RX-05 | 🟡 (workflow written; matrix run pending) |
| FR-5.2 | **Panic isolation.** `#[napi(catch_unwind)]` on every FFI boundary, so a Rust panic becomes a JS `Error` routed to Express error middleware instead of a crash. | RX-11 | ✅ |

## Acceptance benchmarks (proof of positioning)

`express-rs` ships a reproducible `npm run bench` suite that checks four targets against `express@5.3.0` and `fulmine.js`. Owner of the suite: **RX-13**. Owners of the gaps: RX-14, RX-15, RX-16.

| Workload | Target vs stock Express 5 | Target vs `fulmine.js` | Measured 2026-12-09 | Gap owner |
|---|---|---|---|---|
| **Static files + Gzip/Brotli** | ≥15x RPS | Win (offloaded to Tokio threads) | 5.99x static, 2.28x CORS + gzip (RX-03); vs fulmine.js not measured | RX-14 |
| **JSON POST + validation + CORS** | ≥5x RPS, ≥50% lower p99 | Competitive on 1 core, win on 4+ cores | 1.97x JSON POST (RX-03); p99 not measured | RX-15 |
| **10k concurrent SSE streams** | ≥60% lower RSS | Win (off-heap Rust connection state) | ❌ 44% **higher** RSS: 358 MiB vs 249 MiB (RX-08 AC-6) | RX-16 |
| **Alpine Docker (`node:22-alpine`)** | Clean `npm i` in <5 s | Win (fulmine.js fails on musl) | Not measured; musl build not yet run in CI | RX-13 (+ RX-05 matrix) |

**Suite rows (RX-13).** `npm run bench` prints one row per line below. Official run 2026-12-09 at `bed6917` (tokio lane), AMD Ryzen 9 5900X (24 threads), load 7.2, Node v24.22.1, `oha -c 100 -z 10s -w`, warm-up `-c 50 -z 2s`, median of 3 interleaved runs; raw JSON `bench/results/20261210-060703-workloads-bed6917.json`. Other rows of the same run: hello 44,820 RPS (2.06x express, 0.48x fulmine); routes-1000 28,672 (5.02x / 0.45x); realistic-stack 11,669 (1.01x / 0.47x, p99 14.9 vs 11.7 ms, RSS 417 vs 108 MiB).

| Row | Command | Target vs `express` / `fulmine.js` | Official 2026-12-09+ run |
|---|---|---|---|
| `static-br`, `static-gzip` | `npm run bench -- static-br` | ≥15x / ≥1.0x | ⚠️ br 74,066 RPS: 7.50x express, 4.81x fulmine; gzip 73,647: 7.56x / 3.34x. Beats fulmine, misses ≥15x express |
| `json-post@1c`, `json-post@4c` | `npm run bench -- json-post` | ≥5x and p99 ≤0.5x / ≥0.9x on 1 core, ≥1.0x on 4 | ❌ 1c: 16,473 RPS, **0.96x express** (hard gate), 0.29x fulmine, p99 8.8 vs 9.0 ms. 4c: 28,792, 1.68x / 0.48x, p99 6.5 vs 9.0 ms. 1c gap = thread hop (RX-21). Smoke 2026-12-10, libuv lane: 1c 21,087 RPS, 1.25x express, 0.34x fulmine; hard gate holds on that lane |
| `equal-core` (fulmine `cluster: N` vs one express-rs process on N cores) | `npm run bench -- json-post` | RPS per GiB RSS ≥1.0x of fulmine | ❌ 4c: 27,582 RPS at 158 MiB vs fulmine cluster=4 201,106 at 398 MiB; RPS/GiB 0.35x |
| `sse-10k` | `npm run bench -- sse-10k` | RSS ≤0.4x / ≤1.0x | ❌ 367 MiB vs express 261, fulmine 110 (1.41x / 3.33x, lower is better) |
| `alpine-install` | `npm run bench -- alpine-install` | `npm i` <5 s and a served request / fulmine.js fails on musl | ✅ `node:22-alpine`: express-rs `npm i` 964 ms (offline, warm cache) and serves `200`. fulmine.js: `npm i` fails without `git` (ENOENT); with git it installs (15 s) but cannot serve: uWebSockets.js "supports only ... (glibc) Linux". |

## Conflicts with earlier decisions

These FRs contradict decisions recorded in the roadmap or a PRD. The new PRDs follow the FR and record the conflict under `## Decisions`. Exception: C2, where the earlier decision stays until João decides, because it protects user data.

| # | FR | Earlier decision | Why it matters | Handling |
|---|---|---|---|---|
| C1 | FR-2.2 | RX-02: the JS layer owns the Express layer stack. `matchit` cannot express middleware order and `next('route')`. | Matching a route in Rust "before V8" cannot replace the ordered stack without breaking FR-1.2. | RX-15 Phase 1 checks if a Rust pre-match can skip work (404s, method misses) with the stack left in JS. The compat suite (1259/1261) is the gate. |
| C2 | FR-2.3 | RX-06: pooling user-visible `req`/`res` is rejected. Users keep references (`setTimeout(() => req.ip)`), so a reused wrapper shows one request's data to another. | A cross-request data leak is a security bug. GC is about 2% of CPU, so the gain is small. | ⚠️ RX-06 keeps "pool internal state only". Pooling public wrappers needs João's explicit call. |
| C3 | FR-1.6 `app.inject()` | RX-10 non-goal: "supertest already covers in-process tests. Add it only if users ask." | New public API outside Express 5. | RX-17, P3. |
| C4 | FR-3.4, FR-4.4 | Roadmap backlog: native rate limiting, response cache and multipart wait for a demand signal. A native multipart parser is a new API, not drop-in. Response caches cannot appear in benchmarks (AGENTS.md rule 3). | New opt-in APIs. They add no honest benchmark gain. | RX-19, P3. Excluded from every benchmark route. |
| C5 | One-liner "10x+" | Roadmap risk: "10x–20x is a headline, not a gate." Only routes that never enter JS can reach it. | A public claim above measured numbers hurts launch trust. | README and launch copy use RX-13 numbers only. |
| C6 | FR-2.1 "decoupled from Node's event loop" | Architecture 2026-12-09: plain HTTP/1.1 moves onto Node's libuv loop (no thread hop); TLS and HTTP/2 stay on Tokio. | The hop is what loses JS-handled routes to fulmine. | RX-21/RX-22. CPU-heavy work still runs on Tokio (RX-23). |

## Traceability: new PRDs from this document

| PRD | Covers | Priority |
|---|---|---|
| [RX-13 Positioning benchmark suite](PRDs/PRD-RX-13-positioning-benchmark-suite.md) | Acceptance benchmarks (4 workloads, fulmine.js, Alpine) | P1 |
| [RX-14 Static and compression throughput](PRDs/PRD-RX-14-static-compression-throughput.md) | FR-3.1, FR-3.3 speed target (≥15x) | P2 |
| [RX-15 JSON POST throughput and native pre-match](PRDs/PRD-RX-15-json-post-throughput-native-prematch.md) | FR-2.2, JSON POST target (≥5x, p99 −50%) | P2 |
| [RX-16 SSE per-stream memory](PRDs/PRD-RX-16-sse-per-stream-memory.md) | 10k SSE target (≥60% lower RSS) | P2 |
| [RX-17 `app.inject()`](PRDs/PRD-RX-17-app-inject.md) | FR-1.6 | P3 |
| [RX-18 WebSockets](PRDs/PRD-RX-18-websockets.md) | FR-4.2 | P2 |
| [RX-19 Opt-in native middleware](PRDs/PRD-RX-19-opt-in-native-middleware.md) | FR-3.4, FR-4.4 | P3 |
| [RX-20 Lean request objects](PRDs/PRD-RX-20-lean-request-objects.md) | FR-2.3, FR-2.4, beat-fulmine (Layer 4) | P1 |
| [RX-21 libuv lane: spike and core](PRDs/PRD-RX-21-libuv-lane-spike-and-core.md) | FR-2.1 (C6), beat-fulmine (Layer 2) | P1 |
| [RX-22 libuv lane: parity and cutover](PRDs/PRD-RX-22-libuv-lane-parity-and-cutover.md) | FR-4.1, FR-4.3, FR-4.5 on the new lane | P1 |
| [RX-23 Offload pool with batched return](PRDs/PRD-RX-23-offload-pool-batched-return.md) | FR-3.1..FR-3.3 on the new lane, beat-fulmine (Layer 3) | P1 |
| [RX-24 100k idle streams in less RAM than Go](PRDs/done/PRD-RX-24-stream-ram-beat-go.md) | FR-4.2 at scale, beat Go `net/http` on RAM per stream | P2 |
