# PRD-RX-10 — Ecosystem Compatibility: Types, Async Context, Tracing, Testing

**Status:** NOT STARTED
**Priority:** P1 — TypeScript users, APM/tracing tools and existing `supertest(app)` suites hit these on day one.
**Complexity:** 3 (LOW) — 1–5 files (+1), async context across the FFI (+2 judged as concurrency); risk override: none.
**Owner:** Agent
**Depends on:** PRD-RX-07 (close events carry context). Independent of RX-08/RX-09.

## Context

Four day-one gaps:

1. **Types.** `package.json` ships `index.d.ts`, the napi-generated file for the native addon (`RustServer`, `Request`). A TypeScript user who writes `import express from 'express-rs'` gets the addon types, not Express types. `cookie-parser`, `passport` and `helmet` types then do not fit.
2. **`AsyncLocalStorage`.** Rust calls JS through TSFNs (request dispatch, body chunks, RX-07 close). Each call starts with an empty async context. Node `http` runs these callbacks in a context that belongs to the request's async resource. Request-scoped loggers (Pino), Sentry and OpenTelemetry can lose their store in body and close callbacks.
3. **Tracing hooks.** Node publishes `diagnostics_channel` messages `http.server.request.start` and `http.server.response.finish`. OpenTelemetry's `@opentelemetry/instrumentation-http` patches `http.Server.prototype.emit` instead. Our server is not an `http.Server`, so it gets neither. Which hook each APM uses is unverified.
4. **`supertest(app)`.** supertest calls `http.createServer(app)`, which hands real Node `req`/`res` objects to `app`. Our `app.request`/`app.response` prototypes read `this._handle`, which a Node request does not have. Users' test suites crash. RX-04's adapter only fixes the vendored Express suite.

## Solution

- **Types:** add `types/index.d.ts` that re-exports Express's own types: `import e = require('express'); export = e;`. Point `package.json` `types` at it. Move `@types/express@5` to `dependencies` (exact pin, PRD decision recorded below). Keep the addon types internal.
- **Async context:** create one `AsyncResource('HTTPINCOMINGMESSAGE')` per request in `dispatch` (`lib/express.js`). Run the dispatch, body-chunk, `drain` and close callbacks inside it (`resource.runInAsyncScope`). Do this only where a test shows Node `http` behaves differently. Cost on the hot path is measured (AC-5).
- **Tracing hooks:** publish the same two `diagnostics_channel` messages with the same payload shape (`{ request, response, socket, server }`) when the channel has subscribers (`channel.hasSubscribers`, zero cost otherwise). Phase 1 reads OpenTelemetry and dd-trace sources and records which hook each one uses. If OpenTelemetry needs `emit('request')`, make `Server` emit `request` only when it has listeners.
- **`supertest(app)`:** pick per request in `app.handle`: if `req` has no Rust handle, use Express's stock `request`/`response` prototypes for this app. The same router then serves Node `http` too. `supertest(app)` then tests the app on Node `http`. `supertest(server)` with `server = app.listen(0)` tests the Rust path, because supertest calls `server.address()`. The README documents both.

## Non-Goals

- `app.inject()`. supertest already covers in-process tests. Add it only if users ask.
- Hand-written `.d.ts` for Express APIs. Re-export only.
- Rust-side span creation.

## Acceptance Criteria

- [ ] AC-1 [local]: A TypeScript fixture with `strict: true` that uses `cookie-parser`, `helmet`, `passport` and `express-session` types against `import express from 'express-rs'` compiles with 0 errors. The same fixture against `express` also compiles. proof: `npx tsc -p test/types/tsconfig.json` — Evidence: pending.
- [ ] AC-2 [local]: An `AsyncLocalStorage` store set in the first middleware is visible in a later middleware after `await`, in `req.on('data')`/`req.on('end')`, in `res.on('finish')` and in `res.on('close')`. Each observation matches the `TARGET=express` result. proof: `node --test test/integration/async-context.test.mjs` on both targets — Evidence: pending.
- [ ] AC-3 [local]: A `diagnostics_channel` subscriber receives `http.server.request.start` and `http.server.response.finish` once per request with the Node payload keys, on both targets. proof: `node --test test/integration/diagnostics.test.mjs` — Evidence: pending.
- [ ] AC-4 [local]: `@opentelemetry/sdk-node` with auto-instrumentation produces one server span per request with route, status and method attributes. proof: `node --test test/integration/otel.test.mjs` (in-memory exporter) — Evidence: pending.
- [ ] AC-5 [local]: `supertest(app)` and `supertest(app.listen(0))` both pass the RX-02 routing tests. proof: `node --test test/integration/supertest.test.mjs` — Evidence: pending.
- [ ] AC-6 [local]: With no `diagnostics_channel` subscribers and no ALS stores in use, the JSON route shows no RPS drop above 3% against the pre-RX-10 commit. Same flags, CPU model recorded. proof: `bench/gate.sh` — Evidence: pending.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Express types | `import express from 'express-rs'` → `package.json` `types` → `types/index.d.ts` | Replaces addon `index.d.ts` as public types | AC-1 |
| Request async scope | `dispatch` `lib/express.js` → `AsyncResource` → TSFN callbacks (fill `file:line`) | New | AC-2 |
| Tracing hooks | `diagnostics_channel` publish in `dispatch` and `res.end` | New | AC-3, AC-4 |
| Node listener path | `http.createServer(app)` → `app.handle` prototype pick | New | AC-5 |

## Execution Phases

#### Phase 1: Types and supertest
**Status:** NOT STARTED
**Files:** `types/index.d.ts`, `package.json`, `lib/express.js`, `test/types/**`, `test/integration/supertest.test.mjs`
**Implementation:** re-export types. Prototype pick for non-Rust requests.
- [ ] Types compile and both supertest modes pass. proof: `npx tsc -p test/types/tsconfig.json && node --test test/integration/supertest.test.mjs` — covers AC-1, AC-5.

#### Phase 2: Async context and tracing
**Status:** NOT STARTED
**Files:** `lib/express.js`, `lib/request.js`, `lib/response.js`, `test/integration/async-context.test.mjs`, `test/integration/diagnostics.test.mjs`, `test/integration/otel.test.mjs`
**Implementation:** red ALS test on both targets first. Record the OTel/dd-trace hook research under `## Decisions`.
- [ ] Context and spans match Node, with no cost when unused. proof: `node --test test/integration/ && TARGET=express node --test test/integration/ && bench/gate.sh` — covers AC-2, AC-3, AC-4, AC-6.

## Decisions

- 2026-12-09 (agent, at PRD write): `@types/express` becomes a runtime dependency with an exact pin. This is a pin change, so it is recorded here as the PRD decision the repo rules require. The `express` package itself is already a runtime dependency.
