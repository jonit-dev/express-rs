# PRD-RX-17 — `app.inject()` In-Memory Request Dispatch

**Status:** DONE (2026-12-10)
**Priority:** P3 — FR-1.6 asks for it, but `supertest(app)` (RX-10 AC-5) already runs existing suites unchanged. AC-1 adds a faster test path, not a missing capability.
**Complexity:** 2 (LOW) — 1–5 files (+1), new public method (+1 judged); risk override: none.
**Owner:** Agent
**Depends on:** PRD-RX-10 (supertest adapter; shares the request facade setup).

## Context

FR-1.6 asks for `app.inject()`: dispatch a request through the app without a socket, like Fastify's `inject` or `light-my-request`. RX-10 lists it as a non-goal ("add it only if users ask"). The FR doc overrides that (conflict C3). Express 5 has no `inject()`, so this is a new API, and `TARGET=express` cannot run its tests.

## Solution

Reuse `light-my-request` (`7.0.2`, exact pin) via `lib/inject.js`: express-rs apps expose `app.inject(opts, cb)` which delegates to `light-my-request` around `(req, res) => this(req, res)` and returns `{ statusCode, headers, body, payload, rawPayload, json(), ... }`. `lib/express.js` `targetApp()` selects a per-app `kInjectView` when `req?.isLightMyRequest` is set, isolating `light-my-request` prototypes from both Rust `IncomingMessage`/`ServerResponse` and Node `supertest` paths. Native Rust fast paths (`express.static`, `cors` preflight, `compression`) do not run without the Rust server; `inject()` runs their JS fallbacks. The README states that.

## Non-Goals

- Running Rust native middleware inside `inject()`.
- Changing `supertest` behavior.

## Acceptance Criteria

- [x] AC-1 [local]: `await app.inject({ method: 'POST', url: '/users/7', payload: {...} })` returns status, headers and body for the RX-02 routing app, with no port opened. proof: `node --test test/integration/inject.test.mjs` — Evidence: 2026-12-10, `node --test test/integration/inject.test.mjs` 4/4 pass (0 fail; `TARGET=express` skips 4/4 as expected): covers `GET`, `POST /users/7` with `payload`, `headers`, `query`, `res.json()` / `res.body` / `res.payload` / `res.rawPayload`, `404`, chaining, mounted sub-apps, native middleware JS fallbacks, `AsyncLocalStorage`, and listen-guard assertions proving 0 calls to `app.listen`, `net.Server.prototype.listen`, `RustServer.prototype.listen`, and `UvServer.prototype.listen`.
- [x] AC-2 [local]: An error thrown in an async handler reaches error middleware, and its response comes back from `inject()`. proof: `node --test test/integration/inject.test.mjs` — Evidence: 2026-12-10, `node --test test/integration/inject.test.mjs` AC-2 test passes: sync throw, delayed async throw, and `next(err)` all reach `(err, req, res, next)` and return `418` + custom header + JSON body; unhandled async throw without error middleware returns `500`.
- [x] AC-3 [local]: `app.inject` is typed in the RX-10 type surface, and a strict TS fixture that calls it compiles. proof: `npx tsc -p test/types/tsconfig.json` — Evidence: 2026-12-10, `npx tsc -p test/types/tsconfig.json` and `npx tsc -p test/types/tsconfig.express.json` (plus `node --test test/integration/types.test.mjs`) compile with 0 errors under `strict: true`, `skipLibCheck: false`, `nodenext`.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| In-memory dispatch | `app.inject(opts)` → `lib/inject.js` (`light-my-request`) → `app(req, res)` → `targetApp()` (`kInjectView`) in `lib/express.js` | New | AC-1, AC-2 |
| TypeScript surface | `import express from 'express-rs'` → `package.json` `types` → `types/index.d.ts` (`Express.inject`, `Application.inject`) | Extends RX-10 `types/index.d.ts` | AC-3 |
| Documentation | `README.md` Compatibility bullet for `app.inject()` | Documents JS fallback behavior | PRD Solution |

## Execution Phases

#### Phase 1: Inject
**Status:** DONE (2026-12-10)
**Files:** `lib/inject.js`, `lib/express.js`, `types/index.d.ts`, `package.json`, `package-lock.json`, `test/integration/inject.test.mjs`, `test/types/inject.ts`, `test/types/tsconfig.json`, `test/types/tsconfig.express.json`, `README.md`
- [x] Inject works, forwards errors and type-checks. proof: `node --test test/integration/inject.test.mjs && npx tsc -p test/types/tsconfig.json && npx tsc -p test/types/tsconfig.express.json && npx biome check .` — covers AC-1, AC-2, AC-3.

## Decisions

- 2026-12-10 (agent): **`light-my-request` (`7.0.2`, exact pin) wrapped with per-app `kInjectView` + `bind()`.** Chose `light-my-request@7.0.2` over a custom dispatcher, loaded lazily in `lib/inject.js` so apps that never call `app.inject()` pay no startup cost. Passing `app` directly to `light-my-request` triggers its Express detection (`Object.setPrototypeOf(Object.getPrototypeOf(app.request), Request.prototype)`), which would globally mutate `lib/express.js`'s shared `request`/`response` prototypes and break `app.listen()`. Wrapping `this(req, res)` in an arrow function avoids that mutation, and `targetApp()` in `lib/express.js` routes `req?.isLightMyRequest` to a per-app `kInjectView` (`makeView`) whose `.request`/`.response` sit over `light-my-request`'s `Request.prototype`/`Response.prototype` (keeping `express.request`, `express.response`, `supertest(app)`, and Rust `IncomingMessage`/`ServerResponse` isolated even when all three run on the same `app`). Wrapping the dispatch callback with `bind()` from `lib/context.js` preserves `AsyncLocalStorage` stores active at `app.inject()` call time even when `await` invokes `Chain.prototype.then` outside `als.run(...)`.
- 2026-12-10 (agent): **Types live in RX-10 `types/index.d.ts` (not napi-generated `index.d.ts`).** Root `index.d.ts` is auto-generated by `napi build` for the native addon and must not be edited (`AGENTS.md`). `types/index.d.ts` (`package.json` `"types"`) re-exports Express symbols via `export import` aliases, extends `Application` and `Express` with `inject: lmr.BoundInjectFunction`, and exports `InjectOptions`, `InjectResponse`, `InjectChain`, `InjectPayload`, and `InjectCallback`. `test/types/inject.ts` is listed in `test/types/tsconfig.json` while `test/types/tsconfig.express.json` keeps `"files": ["fixture.ts"]` since `@types/express` has no `inject()`.
