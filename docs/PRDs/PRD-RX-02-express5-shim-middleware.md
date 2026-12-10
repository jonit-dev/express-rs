# PRD-RX-02 — Express 5 Shim and Middleware Pipeline

**Status:** NOT STARTED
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

- [ ] AC-1 [local]: An app written against `express` runs unchanged after the import swap: nested routers report the correct `req.baseUrl` and `req.originalUrl`. proof: `node --test test/integration/routing.test.mjs` — Evidence: pending.
- [ ] AC-2 [local]: `next('route')` skips to the next matching route, and a middleware that sends a response stops the chain. proof: `node --test test/integration/middleware.test.mjs` — Evidence: pending.
- [ ] AC-3 [local]: A sync throw, a rejected promise and `next(err)` each reach the error handler. With no error handler, the response is 500. proof: `node --test test/integration/errors.test.mjs` — Evidence: pending.
- [ ] AC-4 [local]: An unmatched path returns Express 5's default 404. proof: `node --test test/integration/errors.test.mjs` — Evidence: pending.
- [ ] AC-5 [local]: A route that never reads headers causes 0 header-materialization calls across the FFI. proof: counter assertion in `test/integration/lazy.test.mjs` — Evidence: pending.
- [ ] AC-6 [local]: Each integration test also runs against real `express@5.3.0` and passes, so the suite checks Express behavior, not our own. proof: `TARGET=express node --test test/integration/` — Evidence: pending.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Express 5 app API | `require('<pkg>')()` → `lib/application.js` → RX-01 `RustServer` (fill `file:line`) | New public entry point | AC-1 |
| Lazy request fields | `req.get()`/`req.headers` getters → `src/request.rs` | Extends RX-01 handle | AC-5 |

## Execution Phases

#### Phase 1: App, router and chain
**Status:** NOT STARTED
**Files:** `lib/express.js`, `lib/application.js`, `lib/router.js`, `lib/layer.js`, `test/integration/routing.test.mjs`, `test/integration/middleware.test.mjs`
**Implementation:** layer stack with path-to-regexp; mount stack for `baseUrl`; one catch-all TSFN from Rust.
- [ ] Routing and middleware chain match Express 5. proof: `node --test test/integration/routing.test.mjs test/integration/middleware.test.mjs` — covers AC-1, AC-2.

#### Phase 2: Errors and fallbacks
**Status:** NOT STARTED
**Files:** `lib/router.js`, `lib/finalhandler.js`, `test/integration/errors.test.mjs`
**Implementation:** wrap handler return values; route rejections to `next(err)`; default 404/500.
- [ ] Error propagation and fallbacks match Express 5. proof: `node --test test/integration/errors.test.mjs` — covers AC-3, AC-4.

#### Phase 3: Lazy req/res and parity run
**Status:** NOT STARTED
**Files:** `lib/request.js`, `lib/response.js`, `test/integration/lazy.test.mjs`
**Implementation:** getter-backed `req`/`res`; FFI call counter behind a test-only export.
- [ ] Lazy hydration holds and the suite passes on both targets. proof: `node --test test/integration/ && TARGET=express node --test test/integration/` — covers AC-5, AC-6.
