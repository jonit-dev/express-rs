# Rust-Backed Express 5 — Roadmap

**Goal:** a drop-in `express@5` replacement. A Rust core (`hyper` + `tokio` + `matchit`, bridged to V8 through `napi` v3) carries the HTTP work. A thin JS shim keeps the Express 5 API. Users change one import line.

**Architecture:** [`../architecture.md`](../architecture.md) — dual-lane hybrid, adopted 2026-12-09 to beat `fulmine.js`.

**Requirements:** [`../functional-requirements.md`](../functional-requirements.md) (FR list, positioning, acceptance benchmarks, conflicts with earlier decisions).

**Name:** `express-rs` (npm, free on 2026-12-09). Repo: https://github.com/jonit-dev/express-rs.

**Ownership:** agents build and decide everything. João touches one step: the npm publish OTP in RX-05.

**Rule for every phase:** a hard verification gate ends each phase. The next phase does not start on a red gate.

## Agent handoff · 2026-12-13

**Start with [RX-54](PRD-RX-54-compiled-native-middleware-pipeline.md) Phase 4 on the latest main.** Record the base SHA.
Read [RX-55](done/PRD-RX-55-native-cookies-access-logging.md) and [RX-56](done/PRD-RX-56-stock-middleware.md) as completed experiments. Keep stock npm packages,
the local patch and opt-in adapters in separate result rows. The stock
row alone decides RX-54. Run one benchmark at a time on each host.

```mermaid
flowchart TD
  A["RX-54 · finish stock qualification"] --> B["RX-20 → 15 → 21 → 23 → 35 · verify carried gates"]
  B --> C["RX-57 · packed installs on seven targets"]
  C --> D["RX-05 · authorized release"]
  D --> E["RX-25 · route lowering and profile"]
  E --> F["RX-30 · opt-in JSON validation"]
  F --> G{"RX-25 recorded GO?"}
  G -->|Yes| H["RX-26 · JIT"]
  G -->|No| I["RX-18 · WebSocket echo"]
  H --> I
  I --> J["RX-24 · idle WebSocket memory"]
```

| Order | Work | Exit before advancing |
|---|---|---|
| 1 | [RX-54](PRD-RX-54-compiled-native-middleware-pipeline.md) | On Ryzen and Intel, isolate reply encoding from dispatch against Phase 3. Follow the PRD's matched-load, saturation and release checks. Require both stock throughput targets, worker memory parity and regression limits. Update the dashboard. |
| 2 | [RX-20](PRD-RX-20-lean-request-objects.md) → [RX-15](PRD-RX-15-json-post-throughput-native-prematch.md) → [RX-21](PRD-RX-21-libuv-lane-spike-and-core.md) → [RX-23](PRD-RX-23-offload-pool-batched-return.md) → [RX-35](PRD-RX-35-batched-reply-abi.md) | Reconcile the carried gates below against the qualified revision. Reuse equivalent evidence. Run only missing checks. |
| 3 | [RX-57](done/PRD-RX-57-packed-install-matrix.md) → [RX-05](PRD-RX-05-packaging-ci-launch.md) | Seven clean installs from packed artifacts on a PR. Only after João authorizes release, run the tagged matrix and verify registry packages per RX-05. |
| 4 | [RX-25](done/PRD-RX-25-route-lowering-oxc-native-ir.md) → [RX-30](done/PRD-RX-30-native-json-body-validation.md) → conditional [RX-26](PRD-RX-26-cranelift-route-jit.md) | Resume the merged lowering work at Phase 2. Prove differential parity and fallback, then record the Phase 3 Go comparison. Validate the opt-in API against Ajv. Start JIT only on a recorded GO. |
| 5 | [RX-18](PRD-RX-18-websockets.md) → [RX-24](done/PRD-RX-24-stream-ram-beat-go.md) | Verify stock WebSocket echo on both transports and the native import separately from [RX-33](PRD-RX-33-native-websocket-routes.md). Then measure 100,000 idle WebSockets against Go. Reuse the completed SSE evidence. |

**Carried gates.** RX-20 and RX-15 own hello, JSON POST, matched-load p99,
route lookup and unmatched requests. RX-21 adds libuv parity and hosted
Windows/macOS proof. RX-23 owns the single-process API comparison.
For RX-35 inspect [the existing flush](../../lib/batch.js) and [RX-43](done/PRD-RX-43-reply-word.md)
before proposing code. Verify per-reply cost, API and four-core JSON POST,
ordering, disconnects, streams and stability. Keep proof in each owning PRD.

**Stop on a red gate.** Record the failing criterion, revision and next
experiment in its PRD. A measured ceiling counts only where that PRD
explicitly allows it. Keep a missed RX-54 target open. Do not intercept
package imports or count patched results as stock. Move completed PRDs
to `done/` with their finishing commit and refresh links.

**Scheduling decisions · 2026-12-13.** This is the recommended execution
order. The index below records the original dependencies and estimates.
RX-57 uses existing RX-05 preparation and precedes its tagged run.
RX-26 is unlocked: RX-25 Phase 3 measured interpreter dispatch at 31% of
handler CPU on `validate-shape`, above the 15% bar (2026-12-14). The other
clause (higher CPU per request than Go) is false, and the ceiling is
recorded in RX-26: the handler path is 2.6 µs of a 21.9 µs request, so the
JIT can win at most ~3.7% of request CPU. RX-30 is independent of JIT.

**State after the RX-57 session · 2026-12-13.** RX-57 is done and its PR
run is green: seven builds, seven packed installs, publish skipped. The
work that stays in order is measurement, not code:

- Order 1 (RX-54 Phase 4) and order 2 (RX-20 → RX-15 → RX-21 → RX-23 →
  RX-35) need the Intel i7-1360P host and a quiet desktop. This session
  had neither: no Intel host was reachable, and RX-54 records A/A spread
  up to 1.669× on the Ryzen desktop, which cannot resolve the under-3%
  deltas those checks require. Both stay open with their own criteria
  unchanged; no result was fabricated from the loaded host.
- Order 3's first half (RX-57) is complete. RX-05's remaining work is
  João's release authorization for the tagged matrix and the npm OTP.
- Orders 4 and 5 (RX-25 → RX-30 → conditional RX-26, then RX-18 → RX-24)
  need the same measurement environment plus a launch decision; they are
  not code-blocked.

**RX-25 Phase 2 · 2026-12-13 (done).** Control flow is in: `if`/`else` (with and
without `else`), strict comparisons and a reply on every path, compiled to a jump IR; a
path that reaches the end without a value deopts to V8, and every path must agree on the
reply's status and kind, and request headers (`req.get`, `req.headers.x`) are readable.
Reply headers (`res.set`) land too, and `express.json()` no longer blocks lowering: the native body layer is
transparent for routing, and a route after it answers only requests that certainly carry no body (a body stays
with V8, which owns body-parser's 400/413). `req.body` fields and `res.type` closed Phase 2; every path must also agree on its reply headers. Phase 3 (Go baseline, RX-26 go/no-go) is next.

Framework item found while gating RX-25, closed 2026-12-13: a handler that set `transfer-encoding` itself sent no
valid reply. The cause was the JSON-route fast path taking `res.set` chains its `res` stand-in cannot run; see the RX-25
Phase 2 gate follow-ups.

**RX-25 Phase 3 · 2026-12-14 (done, GO for RX-26).** The Go baseline and the equal-core rows are measured on the Intel
i7-1360P (result `bench/results/20261214-090106-workloads-e99eef66.json`): express-rs spends 1.10–2.30x less CPU per
request than Go `net/http` on every row (hello 24.8 vs 39.0 µs, hello-pure 17.2 vs 39.5, validate-shape 21.9 vs 49.8,
json-post@1c 4.9 vs 11.2) while serving 1.21–2.31x its RPS on all but json-post@4c (0.92x RPS, still 1.10x less CPU).
The RX-26 profile times the IR against the whole lowered handler path in one release build: 490 ns of 1,596 ns on the
Ryzen desktop and 811 of 2,612 ns on the laptop, so interpreter dispatch is **31% of handler CPU** → **GO** (the 15%
bar), with the ~3.7% request-CPU ceiling recorded in RX-26 so the JIT is scoped to what it can actually win. Release
`.node` 5,892,056 B (main `07f71e5`) → 5,949,408 B (+57,352, +0.97%). Method note: `perf` cannot sample the laptop
(`perf_event_paranoid = 3`, no passwordless sudo) and neither host has valgrind, so the share is timed in a release
build, not sampled; a microbenchmark runs warmer than the server, so 31% is a lower bound.

**RX-30 Phase 3 · 2026-12-14 (done).** Against Ajv on the same route: **2.235x** RPS free and **2.271x** pinned to one
server core, p99 2.00 → 0.65 ms and 1.96 → 0.61 ms (5 rounds of 5 s, 100 connections, interleaved). `bench/gate.sh`
green at 5.49x express, 0 errors, RSS +1.5%. Release `.node` 5,949,408 → 6,020,064 B (+70,656, +1.19%).

**RX-30 Phase 2 · 2026-12-14 (done).** `express.validate({ body })` is in: `src/native/validate.rs` compiles the keyword
subset (one authority, so an unsupported keyword or prototype name throws at setup) and checks the buffered body in the
RX-25 `answer_body` phase, answering 400 before any JS runs; `lib/validate.js` walks the same schema when the route
stays in V8, and `lib/lower.js` lowers `[validate(schema), handler]` with the schema on the layer spec. The 238-pair Ajv
corpus runs twice (lowered and with lowering off) and the two paths answer byte-identical 400 bodies. Two Ajv rules the
corpus taught the subset: lengths count code points, and `type: number` excludes `Infinity`. Phase 3 (Ajv-vs-native A/B
and gate) needs a quiet laptop window.

**RX-24 · 2026-12-13.** Closed. The `MODE=ws` harness and `bench/go-ws`
(`gorilla/websocket`, pinned) held 100,000 idle WebSockets on both targets for
60 s. SSE keeps its win (3.5× lower than Go, 4.6× on `LANE=uv`); the WebSocket
row is lane-dependent: `LANE=uv` holds 100,000 idle connections in 1.6× less RAM
than Go (7.94 vs 12.67 KiB per connection, same run), while the default Tokio
lane uses 1.15× Go's (19.28 vs 17.40; Go itself moved between 10.66 and 17.40
across runs), with the floor
attributed in the PRD and the next experiment named (allocation profile of one
idle connection; pooled read buffers and slabbed gates as the shape of a fix).
The only code change is `src/upgrade.rs` starting each connection's read buffer
at 8 KiB instead of 64 KiB: 30,000 connections went from 26.78 to 22.54 KiB per
connection. RX-18 Phase 2 stays open — on this host the stock `ws` echo runs at
0.96× (Tokio) and 0.90× (libuv) of Express in msg/s with the V8 thread already
33–38% above Express in instructions per message, and the PRD now records that
measurement.

## PRD index

| ID | PRD | Driver | Est. effort | Depends on | Gate |
|---|---|---|---|---|---|
| RX-00 | [Repo scaffold and agent guardrails](done/PRD-RX-00-repo-scaffold-and-guardrails.md) | Agent | 15–30 min | None | ✅ DONE 2026-12-09 |
| RX-01 | [Rust↔V8 bridge and go/no-go benchmark](done/PRD-RX-01-rust-v8-bridge-go-no-go.md) | Agent | 2–4 h | RX-00 | ✅ GO 2026-12-09 (6.13x) |
| RX-02 | [Express 5 shim and middleware pipeline](done/PRD-RX-02-express5-shim-middleware.md) | Agent | 4–8 h | RX-01 | ✅ DONE 2026-12-09 |
| RX-03 | [Rust-native hot-path middleware](done/PRD-RX-03-rust-native-hot-path-middleware.md) | Agent | 6–12 h | RX-02 | ✅ DONE 2026-12-09 (static 5.99x, JSON POST 1.97x, CORS+gzip 2.28x) |
| RX-04 | [Express test suite grind](done/PRD-RX-04-express-test-suite-grind.md) | Agent (overnight loop) | 1–2 days | RX-02 (RX-03 for body/static files) | ✅ DONE 2026-12-09 (99.8%) |
| RX-05 | [Packaging, CI and launch assets](PRD-RX-05-packaging-ci-launch.md) | Agent (João: npm OTP only) | 3–6 h | RX-04, RX-07..RX-11, RX-13, RX-22 (or the RX-21 no-go) | Prebuilt install on all targets without cargo; `npm run bench` reproducible |
| RX-06 | [Framework GC pressure](PRD-RX-06-framework-gc-pressure.md) | Agent | 4–8 h | RX-02, RX-03, RX-04; Phases 2–3 after RX-08 | ⏸ PARTIAL 2026-12-09: baseline + AC-5 done; slab/pool deferred until after RX-07/08 (see PRD Decisions) |
| RX-07 | [Client disconnect propagation](PRD-RX-07-client-disconnect-propagation.md) | Agent | 2–4 h (Rust guard landed in RX-04) | RX-02 | ✅ DONE 2026-12-09 (agy re-gate pending) |
| RX-08 | [Streaming, backpressure and SSE](PRD-RX-08-streaming-backpressure-sse.md) | Agent | 1–2 days | RX-07 | ✅ DONE 2026-12-09 (agy re-gate pending) |
| RX-09 | [Graceful shutdown and server lifecycle](PRD-RX-09-graceful-shutdown-server-lifecycle.md) | Agent | 3–6 h | RX-07 | ✅ DONE 2026-12-09 (agy gate pending) |
| RX-10 | [Types, async context, tracing, supertest](PRD-RX-10-ecosystem-types-async-context-testing.md) | Agent | 4–8 h | RX-07 | ✅ DONE 2026-12-09 |
| RX-11 | [Production hardening](PRD-RX-11-production-hardening.md) | Agent | 3–5 h | RX-02 (AC-6 after RX-03) | ✅ DONE 2026-12-09 (16 KiB head cap → 431) |
| RX-12 | [Native TLS and HTTP/2](PRD-RX-12-native-tls-http2.md) | Agent | 1–2 days | RX-05, RX-08, RX-09 | HTTPS + h2 via ALPN on the Tokio lane; release matrix builds |
| RX-13 | [Positioning benchmark suite](PRD-RX-13-positioning-benchmark-suite.md) | Agent | 3–6 h | RX-03, RX-08 | `npm run bench`: 4 FR workloads vs express and fulmine.js |
| RX-14 | [Static and compression throughput](PRD-RX-14-static-compression-throughput.md) | Agent | 4–8 h | RX-13, RX-22 | static-br ≥15x or ceiling recorded |
| RX-15 | [Route compiler, JSON POST throughput](PRD-RX-15-json-post-throughput-native-prematch.md) (Layer 1) | Agent | 1–2 days | RX-13, after RX-20 (same files) | routes-1000 ≥1.0x fulmine; json-post ≥5x Express; compat 1259/1261 holds |
| RX-16 | [SSE per-stream memory](PRD-RX-16-sse-per-stream-memory.md) | Agent | 4–8 h | RX-13, RX-22 | 10k SSE ≥60% lower RSS or floor recorded |
| RX-17 | [`app.inject()`](PRD-RX-17-app-inject.md) | Agent | 1–2 h | RX-10 | In-memory dispatch, typed |
| RX-18 | [WebSockets](PRD-RX-18-websockets.md) | Agent | 1–2 days | RX-08, RX-09, RX-22 | `ws` and `socket.io` on the same port |
| RX-19 | [Opt-in native middleware](PRD-RX-19-opt-in-native-middleware.md) | Agent | 1–2 days | RX-08, RX-13, RX-15, RX-23 | Rate limit, cache, multipart; none in benchmarks |
| RX-20 | [Lean request objects and corked writes](PRD-RX-20-lean-request-objects.md) (Layer 4) | Agent | 4–8 h | RX-13 | hello and JSON POST ≥0.6x fulmine; hop share decides RX-21 |
| RX-21 | [libuv lane: spike and core](PRD-RX-21-libuv-lane-spike-and-core.md) (Layer 2) | Agent | 2–4 days | RX-20 (go), RX-15 | One binary on Node 22/24/26 + musl; hello and JSON POST ≥1.0x fulmine |
| RX-22 | [libuv lane: parity and cutover](PRD-RX-22-libuv-lane-parity-and-cutover.md) (Layer 2) | Agent | 2–3 days | RX-21, RX-23, RX-09 | Integration + compat suites green on the lane; default for plain HTTP |
| RX-23 | [Offload pool with batched return](PRD-RX-23-offload-pool-batched-return.md) (Layer 3) | Agent | 1–2 days | RX-21, RX-15 | Native middleware on the lane; CORS + gzip + JSON ≥1.5x fulmine |
| RX-24 | [100k idle streams in less RAM than Go](done/PRD-RX-24-stream-ram-beat-go.md) | Agent | 1–2 days | RX-16, RX-22 (RX-18 for WebSockets) | ✅ DONE 2026-12-13 (SSE 3.5× lower than Go; WebSocket row is a recorded miss at 1.15× Go with its owner and next step) |
| RX-25 | [Selective route lowering: oxc + native IR](done/PRD-RX-25-route-lowering-oxc-native-ir.md) (Wave 7 — [Beat Go Epic](EPIC-beat-go-js-routes.md)) | Agent | 3–5 days | RX-13, RX-15, RX-22 | ✅ DONE 2026-12-14: differential parity + 0 V8 calls on Tier 0b; Go CPU/req profile recorded (1.10–2.30x below Go) |
| RX-26 | [Cranelift route JIT backend](PRD-RX-26-cranelift-route-jit.md) (Wave 7, conditional) | Agent | 4–7 days | RX-25 (**GO** 2026-12-14: IR dispatch 31% of handler CPU) | Beat RX-25 IR on handler-path CPU; W^X graceful fallback; multi-arch CI |
| RX-27 | [Flat binary ABI between Rust and V8](PRD-RX-27-flat-binary-abi.md) (Wave 7) | Agent | 2–3 days | RX-20, RX-22, RX-23 | ≥10% V8-route RPS gain (or floor); Rule 2 lazy FFI + isolation |
| RX-28 | [Opt-in multi-isolate V8 worker pool](PRD-RX-28-multi-isolate-worker-pool.md) (Wave 7) | Agent | 2–3 days | RX-09, RX-22, RX-23 | Multi-core workers share 1 Tokio pool; cross-worker drain |
| RX-29 | [ETag and freshness off the V8 thread](PRD-RX-29-etag-freshness-off-v8.md) (Wave 7) | Agent | 4–8 h | RX-20, RX-22, RX-23 | Profile go/no-go at 5% V8 CPU; byte-identical ETag/304 vs Express; ≥5% RPS or floor — ✅ DONE 2026-12-11 (merged; hello 0.76x → 0.93x of fulmine, api 1.79x → 1.95x) |
| RX-30 | [Opt-in native JSON body validation](done/PRD-RX-30-native-json-body-validation.md) (Wave 7) | Agent | 1–2 days | RX-03, RX-19, RX-23 | ✅ DONE 2026-12-14: 400 with 0 JS calls; Ajv parity 238/238; **2.24x** RPS vs the Ajv route |
| RX-33 | [Native WebSocket routes (`app.ws`)](PRD-RX-33-native-websocket-routes.md) | Agent | 1–2 days | RX-18, RX-22, RX-23 | `express-ws` API on Rust framing; echo ≥ `fulmine.js` msg/s and ≥3x Express, or floor recorded |
| RX-34 | [Compiled route call: a short stack view for large route tables](PRD-RX-34-compiled-route-call.md) | Agent | 1 day | RX-15 | routes-1000: router walk -10 us per request, Express semantics unchanged (parity tests on both targets) — ✅ DONE 2026-12-11 (merged; routes-1000 0.61x → 1.15x of fulmine) |
| RX-35 | [Batched reply ABI: one napi call per batch](PRD-RX-35-batched-reply-abi.md) (Wave 7 — the reply half of RX-27) | Agent | 1–2 days | RX-23, RX-27, RX-29 | `reply` < 1.0 us per response (2.0 to 3.6 today, 16% of api and 22% of json-post@4c); api and json-post@4c ≥ 2.00x fulmine |
| RX-54 | [Compiled native middleware pipeline](PRD-RX-54-compiled-native-middleware-pipeline.md) | Agent | 3–5 days | RX-27, RX-49 | Unchanged realistic-stack ≥2× Fulmine, ordinary and workers |
| RX-55 | [Opt-in native cookies and access logging](done/PRD-RX-55-native-cookies-access-logging.md) | Agent | 3–5 days | RX-54 profile and continuation | Cookie and access-log parity with separately measured opt-in results |
| RX-56 | [Stock middleware patch](done/PRD-RX-56-stock-middleware.md) | Agent | Complete | RX-54 profile | Optional patch measured separately |
| RX-57 | [Packed install matrix](done/PRD-RX-57-packed-install-matrix.md) | Agent | 4–8 h | RX-05 preparation, RX-54 | ✅ DONE 2026-12-13 `3184103` (7 packed installs on 7 runners, PR [run 49148182834](https://github.com/jonit-dev/express-rs/actions/runs/49148182834)) |

## Original wave dependencies (historical)

Goal (João, 2026-12-09): beat `fulmine.js`. The launch (RX-05) waits for the fulmine track, so the first public numbers are the ones we want to publish.

```mermaid
flowchart LR
  subgraph W0["Wave 0 · done / finishing"]
    RX0004["RX-00..RX-04 ✅"]
    RX0710["RX-07..RX-10 ✅<br/>agy re-gates pending"]
    RX11["RX-11 ✅"]
  end
  subgraph W1["Wave 1 · measure"]
    RX13["RX-13 head-to-head suite"]
  end
  subgraph W2["Wave 2 · JS cost (L4, L1)"]
    RX20["RX-20 lean objects"]
    RX15["RX-15 route compiler + tiers"]
  end
  subgraph W3["Wave 3 · libuv lane (L2, L3)"]
    RX21["RX-21 lane spike + core"]
    RX23["RX-23 offload pool"]
    RX22["RX-22 parity + cutover"]
  end
  subgraph W4["Wave 4 · launch"]
    RX05["RX-05 packaging + launch<br/>João: npm OTP"]
  end
  subgraph W5["Wave 5 · more beat-fulmine rows"]
    RX12["RX-12 TLS + h2"]
    RX14["RX-14 static"]
    RX16["RX-16 SSE memory"]
    RX18["RX-18 WebSockets"]
    RX24["RX-24 stream RAM vs Go"]
  end
  subgraph W6["Wave 6 · opt-in"]
    RX17["RX-17 app.inject()"]
    RX19["RX-19 rate limit, cache, multipart"]
    RX06["RX-06 Phases 2-3"]
  end
  subgraph W7["Wave 7 · beat Go on JS routes (future epic)"]
    RX25["RX-25 oxc + native IR"]
    RX26["RX-26 Cranelift JIT"]
    RX27["RX-27 flat binary ABI"]
    RX28["RX-28 multi-isolate V8"]
    RX29["RX-29 ETag off V8"]
    RX30["RX-30 native body validation"]
  end
  W0 --> RX13 --> RX20 --> RX15
  RX20 -- "go: hop ≥15%" --> RX21
  RX15 --> RX21 --> RX23 --> RX22 --> RX05
  RX20 -. "no-go: skip RX-21/22,<br/>keep RX-23 Phase 1" .-> RX05
  RX05 --> RX12 & RX14 & RX16 & RX18
  RX16 --> RX24
  RX18 -.-> RX24
  RX22 --> RX17 & RX19 & RX06
  RX05 -. "post-launch epic" .-> RX25 & RX27 & RX28
  RX15 --> RX25
  RX22 --> RX25 & RX27 & RX28
  RX23 --> RX28
  RX25 -- "go: IR >=15% or misses Go" --> RX26
```

**History:** RX-00..RX-04 ran in sequence. RX-07..RX-11 were added on 2026-12-09 as production basics and ran as RX-07 → RX-08 → RX-09, with RX-10 and RX-11 in their own worktrees.

## Backlog (not PRDs yet)

Each item needs a demand signal or a measured gap first. Reasons recorded 2026-12-09:

| Item | Why not now | Revisit when |
|---|---|---|
| ~~Native Rust multipart parser~~ → RX-19 (2026-12-09, FR-4.4) | After RX-08, `busboy`/`multer` stream uploads to disk with bounded V8 memory. A native parser is a new API, not drop-in. | A profile shows multipart parsing as a top cost. |
| ~~WebSockets~~ → RX-18 (2026-12-09, FR-4.2) | `ws` and `socket.io` need `server.on('upgrade', (req, socket, head))` with a Node `Duplex` socket. A Rust-native WS API is not drop-in. | After RX-05. Decide between an `upgrade` socket facade and a native API. |
| ~~Native rate limiting~~ → RX-19 (2026-12-09, FR-3.4) | YAGNI (also rejected in RX-06). Users already run `express-rate-limit` or limit at the proxy. | Users ask for it. |
| ~~Native response cache~~ → RX-19 (2026-12-09, FR-3.4) | Cache invalidation is app semantics. AGENTS.md rule 3 bans response caches in benchmark routes, so it adds no honest speed claim. | Users ask for it. |
| Custom `httparse` parser on the libuv lane | hyper on libuv keeps a hardened parser (request smuggling). | RX-21 AC-5 shows hyper's dispatcher as a top cost. |
| `sonic-rs` JSON parsing into JS objects (schema-validation part → RX-30, 2026-12-10) | Building objects through napi is slower than V8's `JSON.parse`. Rust parsing helps only when it rejects without waking V8, which needs a schema API (not drop-in). Exception: Wave 7 Tier 0b lowered routes keep `req.body` entirely in Rust; see RX-25. | Users ask for native schema validation, or at Wave 7 (RX-25). |
| Constant-handler compile (`res.json({ ok: true })` answered with no JS) | Needs handler source analysis. Helps health checks only. Banned from benchmark routes (AGENTS.md rule 3). General-purpose route lowering that parses inputs and serializes fresh responses moved to RX-25/RX-26; constant-only pre-baking remains rejected for benchmark routes. | Users ask for it. |
| `io_uring` runtime | Neither `monoio` nor `tokio-uring` runs hyper's I/O traits without an adapter. The libuv lane already removes the hop. | A profile shows syscalls as a top cost. |
| ~~Multi-isolate lane (`worker_threads`, each with a libuv lane, `SO_REUSEPORT`)~~ → RX-28 (2026-12-09, [EPIC-beat-go-js-routes](EPIC-beat-go-js-routes.md)) | Promoted as opt-in `{ workers }` mode sharing one Tokio offload pool; transparent isolate cloning cannot serialize live closures or DB pools in Node/V8. | After RX-22/RX-23 and RX-05 launch. |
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
