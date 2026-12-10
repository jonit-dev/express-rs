# PRD-RX-01 — Rust↔V8 Bridge and Go/No-Go Benchmark

**Status:** DONE (2026-12-09) — GO
**Priority:** P1 — the go/no-go gate (AC-4..AC-6) decides if the whole project continues.
**Complexity:** 6 (MEDIUM) — new module (+2), complex concurrency (+2), crosses the Rust/Node build boundary (+2), 1–5 files (+0 after scaffold reuse); risk override: none.
**Owner:** Agent
**Depends on:** PRD-RX-00

## Context

Before any Express compatibility work, prove the core: `hyper` on a multi-threaded Tokio pool accepts connections, routes with `matchit`, calls a JS handler on Node's event loop, and waits for the JS reply before it flushes the socket. If this cannot beat stock Express by 3x under 500 concurrent connections, Express compatibility is worthless.

## Solution

Request flow:

```
socket → hyper (tokio worker) → matchit lookup → ThreadsafeFunction.call(handle)
       → JS handler on Node event loop → res.json(obj) → oneshot::Sender
       → tokio worker awaits oneshot::Receiver → hyper writes response
```

- `RustServer` class exposed through `#[napi]`: `addRoute(method, path, handler)`, `listen(port)`, `close()`.
- HTTP/1.1 and HTTP/2 through `hyper-util` auto connection builder.
- One `ThreadsafeFunction` per route, created at `addRoute`, not per request.
- JS receives an opaque request handle. `req.params` and `req.query` are getters that call into Rust on first read. `res.json(obj)` serializes in JS (`JSON.stringify`) and sends bytes through the oneshot.
- A dropped oneshot (handler threw, or never replied) produces `500`, not a hung socket. Handler exceptions use `catch_unwind` on the Rust side and a try/catch wrapper on the JS side.

Main risk: per-request `ThreadsafeFunction` overhead. If AC-6 misses, profile (`perf` + `--cpu-prof`) and record the FFI cost per call before any redesign (batched calls, a ring buffer).

## Non-Goals

- Express API (`app.get`, middleware, `next`). PRD-RX-02.
- Native middleware. PRD-RX-03.

## Acceptance Criteria

- [x] AC-1 [local]: `GET /users/:id?x=1` returns JSON with the param and query read from JS. proof: `node test/bridge.test.mjs` (node:test + fetch) — Evidence: 2026-12-09 `node --test test/bridge.test.mjs` → `{ id: 42, x: '1' }`, 4/4 pass.
- [x] AC-2 [local]: An HTTP/2 prior-knowledge request gets the same response. proof: `curl --http2-prior-knowledge` step in `test/bridge.test.mjs` — Evidence: 2026-12-09 same run: `curl --http2-prior-knowledge` → http_version 2, same JSON.
- [x] AC-3 [local]: A handler that throws, and a handler that never replies, each return `500` and keep the server alive. proof: `node test/bridge.test.mjs` — Evidence: 2026-12-09 same run: `/throws`, `/rejects`, `/silent` → 500; next `/users/1` → 200.
- [x] AC-4 [local]: 500 connections × 30 s on the JSON route: 0 non-2xx responses and 0 socket errors. proof: `oha -c 500 -z 30s` in `bench/gate.sh` — Evidence: 2026-12-09 `bench/gate.sh`: 0 non-2xx, 0 socket errors over 3 × 30 s (needs `oha -w`; without it oha counts `aborted due to deadline` as errors for both servers).
- [x] AC-5 [local]: RSS stays flat: the last-10-s mean is within 10% of the 10–20-s mean after a 3-run soak. proof: `bench/gate.sh` RSS sampler — Evidence: 2026-12-09 `bench/gate.sh`: RSS 163 → 161 MB (−1.0%) in run 3.
- [x] AC-6 [local]: RPS ≥ 3x stock `express@5.3.0` on the same route, same machine, same `oha` flags. Each request parses `:id` and serializes a fresh object. proof: `bench/gate.sh` — Evidence: 2026-12-09 `bench/gate.sh`: median 76,003 vs 12,394 RPS = **6.13x**.

## Decisions

- 2026-12-09 (João): the agent makes the go/no-go call. GO = AC-4..AC-6 green. NO-GO = profile the FFI boundary, record the per-call cost here, try one redesign (batched TSFN calls); if still <3x, set **Status:** BLOCKED and ping João with the numbers instead of starting RX-02.
- 2026-12-09 (agent): **GO.** Gate result below. No FFI redesign needed. The machine was loaded (load avg 26 on 24 threads) during the run; both servers ran in turn under the same load, so treat the ratio as indicative, not exact.

| Server | RPS per run | Median RPS | non-2xx | socket errors | RSS 10–20 s → last 10 s |
|---|---|---|---|---|---|
| express@5.3.0 | 10959 / 12394 / 15206 | 12394 | 0 | 0 | 125 → 117 MB (−6.6%) |
| express-rs | 74140 / 76003 / 77490 | 76003 | 0 | 0 | 163 → 161 MB (−1.0%) |

CPU: AMD Ryzen 9 5900X (24 threads). Flags: `oha -c 500 -z 30s -w`, 3 runs, release build, Node 24.22.1. Route: `GET /users/:id?x=1`, `Number(params.id)` + fresh object + `JSON.stringify` per request.
- 2026-12-09 (agent): the "never replies" case uses a per-server handler timeout (`new RustServer(timeoutMs)`, default 300 s) because a TSFN request handle is freed only by GC, so a dropped sender alone cannot detect it in time.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| JS route handler on a Rust HTTP server | `createServer().route(...)` `lib/bridge.js:42` → `RustServer.addRoute` `src/server.rs:64`, `listen` `src/server.rs:83`, per-request `handle` `src/server.rs:162` | New | AC-1, AC-4 |

## Execution Phases

#### Phase 1: Server and bridge
**Status:** DONE
**Files:** `src/lib.rs`, `src/server.rs`, `src/request.rs`, `index.js`, `test/bridge.test.mjs`
**Implementation:** hyper service + matchit + TSFN + oneshot; lazy params/query getters; 500 on dropped sender.
- [x] Bridge serves JSON over HTTP/1.1 and HTTP/2 and survives bad handlers. proof: `node test/bridge.test.mjs` — covers AC-1, AC-2, AC-3.

#### Phase 2: Go/no-go benchmark
**Status:** DONE
**Files:** `bench/gate.sh`, `bench/express-baseline.mjs`, `bench/rust-poc.mjs`
**Implementation:** run both servers in turn on the same port and machine; sample RSS each second with `ps`; write a one-table result into this PRD.
- [x] Gate passes: 0 errors, flat RSS, ≥3x Express RPS. proof: `bench/gate.sh` — covers AC-4, AC-5, AC-6.
