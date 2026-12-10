# PRD-RX-10 — Ecosystem Compatibility: Types, Async Context, Tracing, Testing

**Status:** DONE (2026-12-09)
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

- [x] AC-1 [local]: A TypeScript fixture with `strict: true` that uses `cookie-parser`, `helmet`, `passport` and `express-session` types against `import express from 'express-rs'` compiles with 0 errors. The same fixture against `express` also compiles. proof: `npx tsc -p test/types/tsconfig.json` — Evidence: 2026-12-09, `npx tsc -p test/types/tsconfig.json && npx tsc -p test/types/tsconfig.express.json` (TypeScript 7.0.2, strict, nodenext) and `node --test test/integration/types.test.mjs`, 0 errors on both; `--traceResolution` shows `express-rs` resolving to `types/index.d.ts`.
- [x] AC-2 [local]: An `AsyncLocalStorage` store set in the first middleware is visible in a later middleware after `await`, in `req.on('data')`/`req.on('end')`, in `res.on('finish')` and in `res.on('close')`. Each observation matches the `TARGET=express` result. proof: `node --test test/integration/async-context.test.mjs` on both targets — Evidence: 2026-12-09, `node --test test/integration/async-context.test.mjs` and `TARGET=express node --test test/integration/async-context.test.mjs`, 5/5 pass on both (red on express-rs before `lib/context.js`: 3 of 5 failed).
- [x] AC-3 [local]: A `diagnostics_channel` subscriber receives `http.server.request.start` and `http.server.response.finish` once per request with the Node payload keys, on both targets. proof: `node --test test/integration/diagnostics.test.mjs` — Evidence: 2026-12-09, `node --test test/integration/diagnostics.test.mjs` and `TARGET=express ...`, pass on both (red on express-rs before the publish calls).
- [x] AC-4 [local]: `@opentelemetry/sdk-node` with auto-instrumentation produces one server span per request with route, status and method attributes. proof: `node --test test/integration/otel.test.mjs` (in-memory exporter) — Evidence: 2026-12-09, `node --test test/integration/otel.test.mjs` and `TARGET=express ...`, pass on both: 3 server spans with `http.request.method`, `http.response.status_code`, `http.route` (red on express-rs: 0 spans).
- [x] AC-5 [local]: `supertest(app)` and `supertest(app.listen(0))` both pass the RX-02 routing tests. proof: `node --test test/integration/supertest.test.mjs` — Evidence: 2026-12-09, `node --test test/integration/supertest.test.mjs` and `TARGET=express ...`, 2/2 pass on both (red on express-rs: `supertest(app)` crashed in `_takeBody`).
- [x] AC-6 [local]: With no `diagnostics_channel` subscribers and no ALS stores in use, the JSON route shows no RPS drop above 3% against the pre-RX-10 commit. Same flags, CPU model recorded. proof: `bench/gate.sh` — Evidence: 2026-12-09, AMD Ryzen 9 5900X, Node 24.22.1, one release binary for both sides. Interleaved A/B on the JSON route `GET /users/:id` (`get-ab.sh`: oha -c 100, 5 rounds × 5 s, median): pre-RX-10 `f59703e` 27,910 RPS, RX-10 merge 27,330 (−2.1%, rounds overlap 26–30k), express 17,310. `bench/gate.sh` measures the RX-01 bridge PoC, not the shim, so the A/B replaces it as the proof.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Express types | `import express from 'express-rs'` → `package.json` `types` → `types/index.d.ts` | Replaces addon `index.d.ts` as public types | AC-1 |
| Request async scope | `dispatch` `lib/express.js` → `AsyncResource` → TSFN callbacks `lib/express.js` `Server` constructor (`ctx.runInAsyncScope`), `lib/context.js` `bind` used in `lib/request.js` `_read` and `lib/response.js` `_waitDrain` | New | AC-2 |
| Tracing hooks | `diagnostics_channel` publish in `lib/express.js` `publish()` (called by `dispatch`) | New | AC-3, AC-4 |
| Node listener path | `http.createServer(app)` → `app.handle` → `nodeView()` in `lib/express.js` | New | AC-5 |

## Execution Phases

#### Phase 1: Types and supertest
**Status:** DONE
**Files:** `types/index.d.ts`, `package.json`, `lib/express.js`, `test/types/**`, `test/integration/supertest.test.mjs`
**Implementation:** re-export types. Prototype pick for non-Rust requests.
- [x] Types compile and both supertest modes pass. proof: `npx tsc -p test/types/tsconfig.json && node --test test/integration/supertest.test.mjs` — covers AC-1, AC-5.

#### Phase 2: Async context and tracing
**Status:** DONE
**Files:** `lib/express.js`, `lib/request.js`, `lib/response.js`, `test/integration/async-context.test.mjs`, `test/integration/diagnostics.test.mjs`, `test/integration/otel.test.mjs`
**Implementation:** red ALS test on both targets first. Record the OTel/dd-trace hook research under `## Decisions`.
- [x] Context and spans match Node, with no cost when unused. proof: `node --test test/integration/ && TARGET=express node --test test/integration/ && bench/gate.sh` — covers AC-2, AC-3, AC-4, AC-6.

## Decisions

- 2026-12-09 (agent, at PRD write): `@types/express` becomes a runtime dependency with an exact pin. This is a pin change, so it is recorded here as the PRD decision the repo rules require. The `express` package itself is already a runtime dependency.
- 2026-12-09 (agent, RX-10 build): **Types.** `types/index.d.ts` is `import e = require('express'); export = e`. `package.json` gets `"types": "types/index.d.ts"` and `types` in `files`. `@types/express` is `5.0.6` in `dependencies`. The napi `index.d.ts` stays in `files` because `index.js` is still shipped. Fixture: `test/types/fixture.ts`, with `tsconfig.json` (express-rs via `paths`, so `package.json` `types` is exercised) and `tsconfig.express.json` (same file against `@types/express`). TypeScript 7 removed `node10` and `baseUrl`, so the config uses `nodenext`. Dev deps (exact): `typescript`, `@types/node@24`, `@types/cookie-parser`, `@types/express-session`, `@types/passport`, `helmet`, `passport`, `@opentelemetry/sdk-node`, `instrumentation-http`, `instrumentation-express`, `sdk-trace`.
- 2026-12-09 (agent): **supertest(app).** `app.handle` is wrapped in `createApplication`. A request that is not our `IncomingMessage` runs `handle` on `nodeView(app)`: `Object.create(app)` with `request`/`response` set to Express's stock prototypes. The router, settings, locals and mounted apps are shared. Mounted express-rs apps get their own view, so the parent's prototypes are restored correctly after a mounted app falls through (tested). Cost on the Rust path: one `instanceof` per `app.handle`. Known difference: on the Node path `req.app` is the view, not `app` itself (`req.app === app` is false; `req.app.get()`, `.locals`, `.mountpath` work). Customizations added to `app.request`/`app.response` do not apply on the Node path.
- 2026-12-09 (agent): **AsyncLocalStorage, measured against `TARGET=express`.** Node keeps a store in: later middleware after `await`; `res` `finish`/`close` and `req` `close` of a response ended in the handler; the first `data`/`end` of a body that arrived before the listeners; `drain` and the `close` after it; and every request callback when `listen()` ran inside `als.run()`. Node loses it in later body chunks and in abort callbacks (socket context). express-rs lost it in `data`/`end` (body TSFN), `drain` (TSFN) and the listen-time store (TSFN starts empty). Fix, `lib/context.js`: `new AsyncResource('HTTPINCOMINGMESSAGE')` per server in the `Server` constructor (so it captures the `listen()` context), and `dispatch` runs inside it. `readBody` and `onDrain` callbacks are bound to the context active when they are registered. Measured in isolation on this machine: `new AsyncResource(...)` 9 ns, `runInAsyncScope` 12 ns, but `AsyncResource.bind` 1.7 us, so `bind` is a hand-made closure over one resource. Reviewer fix 2026-12-09: `requireManualDestroy: true` was dropped. With it, a user `async_hooks.createHook({init, destroy})` saw an `init` per body read and drain and never a `destroy` (301 inits, 301 live on 300 POSTs; TARGET=express: 2). Without it, Node arms the GC destroy hook only when destroy hooks exist, so the cost with no hooks is unchanged. Regression test: `async-context.test.mjs`, counts init/destroy over 200 POSTs. The abort callback is not bound: Node reports a disconnect with an empty context, and so does express-rs. Deliberate superset: later body chunks keep the store in express-rs, where Node loses it. No monkey-patch of `AsyncLocalStorage` was used to detect "a store exists" (it would miss stores created before `require('express-rs')`).
- 2026-12-09 (agent): **Hot-path cost (no store, no subscriber).** Per request: one `runInAsyncScope` (about 12 ns in isolation), three `channel.hasSubscribers` reads, one `http.Server.prototype.emit !== EventEmitter.prototype.emit` check. Per streamed body: one `bind` (about 40 ns). Nothing else. AC-6 stays open: the orchestrator measures it with `bench/gate.sh`.
- 2026-12-09 (agent): **Tracing hooks, research.** Node 24 publishes three channels, not two: `http.server.response.created` `{request,response}`, `http.server.request.start` and `http.server.response.finish` `{request,response,socket,server}`. All three are published, in Node's order (created, start, handler, finish), once per request. `finish` is published from a `res.once('finish')` registered before user code, only when subscribed at dispatch. OpenTelemetry `@opentelemetry/instrumentation-http@0.302.0` (`dist/http.cjs`) does not use `diagnostics_channel` for the server: it wraps `http.Server.prototype.emit` and handles `emit('request', req, res)`, starting the span and the context there. `Server` therefore routes a request through `http.Server.prototype.emit.call(server, 'request', req, res)` only when that function is no longer `EventEmitter.prototype.emit` (that is, when an APM patched it); our own `'request'` listener then calls the app. Without a patch the app is called directly. dd-trace 6.27.0 (`datadog-instrumentations/src/http/server.js`) also wraps `Server.prototype.emit`, so the same entry works for it, but it also wraps `http.ServerResponse.prototype` methods (`writeHead`, `end`, `setHeader`...) that our facade does not inherit. dd-trace was not run: unverified.
- 2026-12-09 (agent): **Environment.** A worktree under `.claude/` fails 8 vendored tests (`res.download`, `req.ip`) and aborts the run, on both targets, because `send` rejects dot-directories in absolute paths: `node scripts/compat-report.mjs` reports 800/808 there for express too. The 1259/1261 gate was run on a copy of the worktree outside any dot-directory.
- 2026-12-09 (agent): **Found, not fixed (out of scope).** With a request body, express-rs emits `req` `'close'` twice (the `req.emit('close')` in `res.end()` plus Readable's autoDestroy); Node emits it once.
