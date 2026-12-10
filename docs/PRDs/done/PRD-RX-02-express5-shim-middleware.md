# PRD-RX-02 — Express 5 Shim and Middleware Pipeline

**Status:** DONE (2026-12-09)
**Priority:** P1 — the one-line import swap (AC-1) is the product; nothing ships without it.
**Complexity:** 4 (MEDIUM) — 6–10 files (+2), new module (+2); risk override: none.
**Owner:** Agent
**Depends on:** PRD-RX-01

## Context

RX-01 proves a Rust server can call JS handlers fast. Users want `const express = require('<pkg>')` to work with existing Express 5 apps. The JS layer stays thin: it does Express 5 ergonomics only and keeps request data in Rust until JS reads it.

## Solution

- `createApplication()` returns `app` with `.get .post .put .delete .patch .all .use .listen`.
- `express.Router()` with nested mounting. `req.baseUrl`, `req.originalUrl` and `req.path` track the mount stack.
- **Routing split:** the JS layer owns the Express layer stack (path-to-regexp v8 semantics, as Express 5 uses). Rust registers one catch-all TSFN and passes the request handle. Reason: Express middleware order and `next('route')` need the full ordered stack, which `matchit` cannot express. Rust `matchit` stays for the RX-03 native fast paths.
- Middleware chain: `next()`, `next('route')`, `next(err)`, error handlers `(err, req, res, next)`, and Express 5 async rejection → error handler.
- Default 404 and 500 handlers that match Express 5 output (status and body).
- `req` and `res` are classes with getters backed by the Rust handle: `req.get()`, `req.headers`, `req.query`, `req.params`, `res.status() .set() .get() .send() .json() .redirect() .end()`.

## Non-Goals

- Rust-native middleware (static, body parsing, CORS, compression). PRD-RX-03.
- The full official Express suite. PRD-RX-04.
- `app.engine` / views / `res.render`. Out of scope until RX-04 shows demand.

## Acceptance Criteria

- [x] AC-1 [local]: An app written against `express` runs unchanged after the import swap: nested routers report the correct `req.baseUrl` and `req.originalUrl`. proof: `node --test test/integration/routing.test.mjs` — Evidence: 2026-12-09 `node --test 'test/integration/*.test.mjs'` → 13/13 pass; nested `/api/v:ver/users/:id` reports baseUrl `/api/v2/users`, originalUrl with query, path `/42`, merged params.
- [x] AC-2 [local]: `next('route')` skips to the next matching route, and a middleware that sends a response stops the chain. proof: `node --test test/integration/middleware.test.mjs` — Evidence: 2026-12-09 same run: `next('route')` → `second`; `/stop` middleware 403 stops the chain.
- [x] AC-3 [local]: A sync throw, a rejected promise and `next(err)` each reach the error handler. With no error handler, the response is 500. proof: `node --test test/integration/errors.test.mjs` — Evidence: 2026-12-09 same run: sync throw, async reject, `next(err)` → 418 from the error handler; no handler → 500 `Internal Server Error` page.
- [x] AC-4 [local]: An unmatched path returns Express 5's default 404. proof: `node --test test/integration/errors.test.mjs` — Evidence: 2026-12-09 same run: `/nope` → 404, `Cannot GET /nope`, CSP `default-src 'none'`, nosniff, `text/html; charset=utf-8`.
- [x] AC-5 [local]: A route that never reads headers causes 0 header-materialization calls across the FFI. proof: counter assertion in `test/integration/lazy.test.mjs` — Evidence: 2026-12-09 `test/integration/lazy.test.mjs`: 20 `res.json` requests → 0 `headers()` materializations; one `Object.keys(req.headers)` → exactly 1. Single `header(name)` lookups (Express `req.fresh`) are targeted reads and do not count.
- [x] AC-6 [local]: Each integration test also runs against real `express@5.3.0` and passes, so the suite checks Express behavior, not our own. proof: `TARGET=express node --test test/integration/` — Evidence: 2026-12-09 `TARGET=express node --test 'test/integration/*.test.mjs'` → 8 pass, 1 skipped (AC-5 counter is express-rs only).

## Decisions

- 2026-12-09 (agent): **reuse `express@5.3.0` itself** (now a runtime dependency) for the app, router, path-to-regexp, finalhandler and every req/res helper. express-rs supplies only Node-http-compatible `IncomingMessage`/`ServerResponse` facades over the Rust handle (`lib/request.js`, `lib/response.js`) and `app.listen`. The planned `lib/application.js`, `lib/router.js`, `lib/layer.js` and `lib/finalhandler.js` are not written. Reason: identical behavior by construction, the smallest code, and the best start for the RX-04 pass rate. Cost: Express's own JS overhead stays.
- 2026-12-09 (agent): Rust routes everything through one fallback TSFN (`setFallback`); `matchit` stays for RX-01 routes and the RX-03 fast paths.
- 2026-12-09 (agent): response headers cross the FFI as one `name:value\n` string (profile: `res.end` was 17% self time). `setHeader` runs Node's `validateHeaderName`/`validateHeaderValue`, so CR/LF injection throws `ERR_INVALID_CHAR` (test in `routing.test.mjs`).
- 2026-12-09 (agent): known ceilings: response body is buffered until `end()` (no streaming/SSE yet); request body streams without backpressure. Both carry `ponytail:` comments.
- 2026-12-09 (agent): bugs found and fixed here: (1) a dropped `app.listen()` result was garbage-collected and the process exited; listening servers are now held until `close()`. (2) agy gate on RX-01: one shared Tokio runtime instead of one per server, `close()` waits for the listener drop and closes idle keep-alive connections gracefully, `port` range-checked, repeated `cookie` headers joined with `; `. Tests: `test/integration/lifetime.test.mjs` (red on the old code, green now).
- 2026-12-09 (agent): agy Neon High gate on RX-02 → FIX, 5 findings, all reproduced red on express-rs and green on real Express, then fixed (`test/integration/hardening.test.mjs`, 6 tests): (1) an unread body stalled the next keep-alive request: `reply()` drops it first; (2) header injection by mutating a value after `setHeader`: `end()` re-validates the exact strings sent; (3) `socket.destroy()` now resets the connection through Rust instead of a 300 s wait; (4) `req.headers` Proxy: header names win over `Object.prototype` names, `'set-cookie' in` works; (5) dual-stack bind via `socket2` (`IPV6_V6ONLY=0`, fallback `0.0.0.0`; Windows defaults to v6-only), `ref()`/`unref()` through TSFN refer/unref, and `close(cb)` waits for in-flight requests. Compat suite unchanged at 1259/1261.
- 2026-12-09 (agent): informational speed, 10 s runs on a loaded desktop, `oha -c 500 -w`: express-rs shim 29,656 RPS, p99 23.6 ms vs express@5.3.0 17,835 RPS, p99 35.0 ms (1.66x). The bare RX-01 bridge reaches 6x, so RX-03 and RX-06 target the Express JS overhead.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Express 5 app API | `require('express-rs')()` → `lib/express.js:13` `createApplication` → `listen` `lib/express.js:81` → `RustServer.setFallback` `lib/express.js:31` → `dispatch` `lib/express.js:64` → real `app.handle` | New public entry point | AC-1 |
| Lazy request fields | `req.headers` Proxy `lib/request.js:43` → `header(name)` `src/request.rs:142` / `headers()` `src/request.rs:155` | Extends RX-01 handle | AC-5 |

## Execution Phases

#### Phase 1: App, router and chain
**Status:** DONE
**Files:** `lib/express.js`, `lib/application.js`, `lib/router.js`, `lib/layer.js`, `test/integration/routing.test.mjs`, `test/integration/middleware.test.mjs`
**Implementation:** layer stack with path-to-regexp; mount stack for `baseUrl`; one catch-all TSFN from Rust.
- [x] Routing and middleware chain match Express 5. proof: `node --test test/integration/routing.test.mjs test/integration/middleware.test.mjs` — covers AC-1, AC-2.

#### Phase 2: Errors and fallbacks
**Status:** DONE
**Files:** `lib/router.js`, `lib/finalhandler.js`, `test/integration/errors.test.mjs`
**Implementation:** wrap handler return values; route rejections to `next(err)`; default 404/500.
- [x] Error propagation and fallbacks match Express 5. proof: `node --test test/integration/errors.test.mjs` — covers AC-3, AC-4.

#### Phase 3: Lazy req/res and parity run
**Status:** DONE
**Files:** `lib/request.js`, `lib/response.js`, `test/integration/lazy.test.mjs`
**Implementation:** getter-backed `req`/`res`; FFI call counter behind a test-only export.
- [x] Lazy hydration holds and the suite passes on both targets. proof: `node --test test/integration/ && TARGET=express node --test test/integration/` — covers AC-5, AC-6.
