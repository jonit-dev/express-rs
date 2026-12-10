# PRD-RX-04 — Express Test Suite Grind

**Status:** DONE (2026-12-09)
**Priority:** P1 — "drop-in" is an unproven claim until AC-3 measures the pass rate.
**Complexity:** 3 (LOW) — fixes land in existing RX-02/RX-03 files (+1), harness is new (+2 judged as new module); risk override: none.
**Owner:** Agent (overnight loop)
**Depends on:** PRD-RX-02 (routing/req/res files), PRD-RX-03 (body-parser and static files)

## Context

The official `expressjs/express` v5 test suite is a deterministic pass/fail oracle. An agent loop can fix one failing file at a time overnight.

**Blocking incompatibility:** the suite uses `supertest` as `request(app)`. supertest then calls `http.createServer(app)`, which needs `app` to be a Node `(req, res)` listener. A Rust-owned socket is not that listener, so without an adapter no test reaches our server.

## Solution

1. Vendor the suite at the `v5.3.0` tag into `test/express-compat/`, with its `LICENSE` (MIT) and the tag hash in a `VENDORED.md`.
2. **supertest adapter** (`test/express-compat/support/supertest-shim.js`): when given our `app`, call `app.listen(0)`, read the port, and pass `http://127.0.0.1:<port>` to the real supertest. Close the server after the test. Load it through the runner config, never by editing test files.
3. Map `require('..')` / `require('../')` to our package through a mocha `--require` hook.
4. `scripts/compat-report.mjs` runs mocha with the JSON reporter and writes `compat-report.json` (per-file pass/fail/skip) and a one-line total.
5. Loop rule for the agent: take one failing file, fix the Rust core or JS shim, rerun that file, then rerun the full suite to catch regressions. **Never edit a vendored test file.**
6. Out-of-scope files go in `test/express-compat/SKIPPED.md` with one reason each (for example, tests that reach `res.socket` internals or `http.Server` events that a Rust backend cannot expose). The denominator excludes only listed files.

## Non-Goals

- Passing tests that need Node `http.Server` socket internals.
- Express 4 compatibility.

## Acceptance Criteria

- [x] AC-1 [local]: The vendored suite runs against real `express@5.3.0` with the adapter loaded and passes ≥99%, so the adapter does not break the oracle. proof: `TARGET=express node scripts/compat-report.mjs` — Evidence: 2026-12-09 `TARGET=express node scripts/compat-report.mjs` → 1259/1261 (99.8%). The 2 misses are `req.ip` tests that read the client socket address supertest exposes only for its own servers (adapter limit, same on both targets).
- [x] AC-2 [local]: No vendored test file differs from the upstream tag. proof: `git diff --exit-code <tag> -- test/express-compat/test/` (or a hash check script) — Evidence: 2026-12-09 `node scripts/compat-report.mjs --check-vendored` → `ok (identical to v5.3.0)` (fresh clone + `diff -r` of `test/` and `examples/`).
- [x] AC-3 [local]: ≥85% of in-scope tests pass against our package. proof: `node scripts/compat-report.mjs` — Evidence: 2026-12-09 `node scripts/compat-report.mjs` → **1259/1261 (99.8%)**, identical to the real-express oracle. 0 files skipped.
- [x] AC-4 [local]: Every skipped file has a written reason. proof: `node scripts/compat-report.mjs --check-skips` exits 0 — Evidence: 2026-12-09 `node scripts/compat-report.mjs --check-skips` → `ok (0 skipped)`.

## Decisions

- 2026-12-09 (agent): `require('..')` is mapped by a vendored-root `test/express-compat/index.js` (target switch), not a resolve hook: smaller, and it also covers the examples' `require('../../')`. `lib/utils.js` and `lib/express.js` pass-throughs serve the tests that import Express internals.
- 2026-12-09 (agent): the shim calls `app.listen(0)` with no host. Node resolves an explicit host asynchronously, so `address()` was `null` (first oracle run: 16.7%).
- 2026-12-09 (agent): RX-04 ran before RX-03 because RX-02 reuses Express's JS `body-parser` and `serve-static`, so those files already pass. RX-03 must keep this rate when its native stages replace them.

## Fix loop log

| Step | express-rs pass rate | Fix |
|---|---|---|
| Baseline | 1238/1271 (97.4%) | — |
| 1 | 1257/1261 (99.7%) | `res.end()`/`write()` call `_implicitHeader()` → `writeHead()`, so `on-headers` hooks (express-session, morgan) fire; `_header` getter |
| 2 | (cookie-sessions 3/3) | headers live in Node's `kOutHeaders` slot, so `OutgoingMessage.prototype.setHeader.call(res)` (the `cookies` module) works; `_isLenientHeaderValidation()` |
| 3 | 1259/1261 (99.8%) | client-abort detection: Rust drop guard on the per-request future + lazy weak `onAbort` TSFN; socket `close`, `req.aborted`, `socket.writable` |

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Express suite runs against our package | `node scripts/compat-report.mjs` → mocha `--require` `test/express-compat/support/supertest-shim.js:11` (`toUrl` → `app.listen(0)`) + `test/express-compat/index.js` (target switch) | New harness | AC-1, AC-3 |

## Execution Phases

#### Phase 1: Vendor and harness
**Status:** DONE
**Files:** `test/express-compat/**` (vendored), `test/express-compat/support/supertest-shim.js`, `scripts/compat-report.mjs`
**Implementation:** steps 1–4 above; record the first baseline pass rate here.
- [x] Oracle runs on real Express and the baseline for our package is recorded. proof: `TARGET=express node scripts/compat-report.mjs && node scripts/compat-report.mjs` — covers AC-1, AC-2.

#### Phase 2: Fix loop
**Status:** DONE
**Files:** `lib/**`, `src/**` (fixes only)
**Implementation:** one failing file per iteration; append the pass rate after each fix to a log table in this PRD. Stop after two failed attempts on the same file with the same cause, then move it to a `## Decisions` entry (skip with reason or re-plan).
- [x] In-scope pass rate ≥85% with every skip justified. proof: `node scripts/compat-report.mjs --check-skips` — covers AC-3, AC-4.
