# PRD-RX-36 — Express compat suite: 1261 of 1261

**Status:** DONE 2026-12-10
**Priority:** P1 — drop-in compatibility is the top-weighted dashboard criterion.
**Complexity:** 1 (LOW) — 1 harness file, no Rust change.
**Owner:** Agent
**Depends on:** PRD-RX-04.

## Context

The vendored Express 5.3.0 suite scored 1259 of 1261. The 2 failures are in `test/req.ip.js`:

- `req .ip when X-Forwarded-For is present when "trust proxy" is disabled should return the remote address`
- `req .ip when X-Forwarded-For is not present should return the remote address`

Both fail with `Cannot read properties of undefined (reading 'address')`. The test calls `getExpectedClientAddress(test._server)`, and `test._server.address()` must return the listen address of the server.
`test/express-compat/support/supertest-shim.js` hands supertest a URL instead of an app (a Rust-owned socket cannot be wrapped in `http.createServer`). supertest sets `_server` only for an app it listens on itself, so `_server` was `undefined`.

Root cause: the harness, not express-rs. Real Express failed the same 2 tests (`TARGET=express`: 1259/1261), so `req.ip`, `req.socket.remoteAddress` and the trust-proxy path were already correct.

## Solution

`supertest-shim.js` wraps the supertest object (and `agent`) in a `Proxy`. Each created test gets `_server = { address }` that forwards to the real `app.listen(0)` server. The object has no `_handle`, so supertest does not close the server early. No file under `test/express-compat/test` changed.

## Acceptance Criteria

- [x] AC-1 [local]: The 2 tests pass on express-rs (default lane and `LANE=uv`) and on real Express. proof: `node scripts/compat-report.mjs --file test/req.ip.js` — Evidence: 2026-12-10, before the shim change: express-rs 4/6 on both lanes (`LANE=uv` too), after: 6/6.
- [x] AC-2 [local]: Full suite 1261/1261 on every target. proof: `node scripts/compat-report.mjs`, `LANE=uv node scripts/compat-report.mjs`, `TARGET=express node scripts/compat-report.mjs` — Evidence: 2026-12-10, from a plain-path copy (a `.claude/` path makes `send` reject dot-directories: 800/808). Before: express-rs 1259/1261, express 1259/1261. After: default lane 1261/1261, uv lane 1261/1261, express 1261/1261.
- [x] AC-3 [local]: `npm run check` passes. Evidence: 2026-12-10, `npm run check` exit 0 (187 pass, 0 fail in the last node run).

## Decisions

- 2026-12-10: Fix the harness, not express-rs. The failing assertion reads a field that only supertest sets, and real Express fails it too.
- 2026-12-10: Expose `address()` only (not the server object): supertest `end()` closes a `_server` that has a `_handle`, which would close the shared server before `afterEach`.
- 2026-12-10 (review gate Opus 5.5 xhigh, `.afk/review-compat.txt`): verdict FIX for doc gaps only. Raised the compat gate to 1261 in `.github/workflows/release.yml` and `.claude/skills/performance-loop/SKILL.md`, and the EPIC invariant. Open PRDs of other lanes keep their `1259/1261` ACs (they hold their own files; 1261 satisfies them). Fixed the nit: chained `agent(app).set(...).get(...)` now keeps `_server` (the proxy returns `receiver` when a method returns `this`).
