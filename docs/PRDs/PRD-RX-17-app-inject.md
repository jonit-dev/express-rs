# PRD-RX-17 — `app.inject()` In-Memory Request Dispatch

**Status:** NOT STARTED
**Priority:** P3 — FR-1.6 asks for it, but `supertest(app)` (RX-10 AC-5) already runs existing suites unchanged. AC-1 adds a faster test path, not a missing capability.
**Complexity:** 2 (LOW) — 1–5 files (+1), new public method (+1 judged); risk override: none.
**Owner:** Agent
**Depends on:** PRD-RX-10 (supertest adapter; shares the request facade setup).

## Context

FR-1.6 asks for `app.inject()`: dispatch a request through the app without a socket, like Fastify's `inject` or `light-my-request`. RX-10 lists it as a non-goal ("add it only if users ask"). The FR doc overrides that (conflict C3). Express 5 has no `inject()`, so this is a new API, and `TARGET=express` cannot run its tests.

## Solution

Reuse `light-my-request` if it accepts a Node-style `(req, res)` handler: express-rs apps are callable as `app(req, res)` with Node `IncomingMessage`/`ServerResponse`, as on Express. Then `app.inject(opts)` is a thin wrapper that returns `{ statusCode, headers, body, json() }`. Native Rust fast paths (static, CORS preflight) do not run without the Rust server. `inject()` runs their JS fallbacks. The README states that.

Write a custom dispatcher only if `light-my-request` cannot drive the app. Record that under `## Decisions`.

## Non-Goals

- Running Rust native middleware inside `inject()`.
- Changing `supertest` behavior.

## Acceptance Criteria

- [ ] AC-1 [local]: `await app.inject({ method: 'POST', url: '/users/7', payload: {...} })` returns status, headers and body for the RX-02 routing app, with no port opened. proof: `node --test test/integration/inject.test.mjs` — Evidence: pending.
- [ ] AC-2 [local]: An error thrown in an async handler reaches error middleware, and its response comes back from `inject()`. proof: `node --test test/integration/inject.test.mjs` — Evidence: pending.
- [ ] AC-3 [local]: `app.inject` is typed in the RX-10 type surface, and a strict TS fixture that calls it compiles. proof: `npx tsc -p test/types/tsconfig.json` — Evidence: pending.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| In-memory dispatch | `app.inject(opts)` → `lib/express.js` → app handler | New | AC-1 |

## Execution Phases

#### Phase 1: Inject
**Status:** NOT STARTED
**Files:** `lib/express.js`, `package.json` (pinned `light-my-request`), `test/integration/inject.test.mjs`, RX-10 type file
- [ ] Inject works, forwards errors and type-checks. proof: `node --test test/integration/inject.test.mjs && npx tsc -p test/types/tsconfig.json` — covers AC-1, AC-2, AC-3.
