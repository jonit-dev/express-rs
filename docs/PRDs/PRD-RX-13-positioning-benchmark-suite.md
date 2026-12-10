# PRD-RX-13 — Positioning Benchmark Suite

**Status:** NOT STARTED
**Priority:** P1 — no launch claim in [functional-requirements.md](../functional-requirements.md) has proof until AC-1..AC-5 measure the four positioning workloads.
**Complexity:** 3 (LOW) — 1–5 files (+1), external packages under test (`fulmine.js`, Docker images) (+1), new bench workloads judged as a new module (+1); risk override: none.
**Owner:** Agent
**Depends on:** PRD-RX-08 (SSE), PRD-RX-03 (native static, CORS, compression). The Alpine workload needs a musl binary: build it locally with `-x` (zig), or take it from the RX-05 matrix.

## Context

[functional-requirements.md](../functional-requirements.md) sets four acceptance benchmarks against `express@5.3.0` and `fulmine.js` 5.34.4 (npm, uWebSockets.js core). Existing tools measure only part of it:

- `bench/workloads.sh` (RX-03): `static`, `json`, `api` (CORS + gzip) against `express` only. It reports RPS, not p99. No Brotli, no validation, no `fulmine.js`.
- `bench/sse-hold.mjs` (RX-08 AC-6): 10k idle SSE streams with RSS for both servers. Not in a suite.
- RX-05 plans `npm run bench` in `benchmarks/run.mjs` with `ultimate-express`. It does not exist yet.

## Solution

Extend `bench/workloads.sh` and `bench/workloads-app.mjs`. Do not write a second harness.

- **Targets:** `express`, `express-rs`, `fulmine` (same app file, the import picks the package). Pin `fulmine.js` exactly in `devDependencies`.
- **Workloads:** `hello` (`GET /users/:id?q=x` → `res.json`), `routes-1000` (1,000 routes, a param in each, request to a late one), `realistic-stack` (`helmet`, `cors`, `cookie-parser`, `express.json()`, `morgan`, as in fulmine's own table), `static-br` (static file with `accept-encoding: br` and `gzip` runs), `json-post` (POST + hand-written schema check + `cors()`), `sse-10k` (wraps `bench/sse-hold.mjs`, adds the `fulmine` target), `alpine-install` (`docker run node:22-alpine`, timed `npm i` of the packed tarballs, offline cache warm, no Rust toolchain).
- **Cores:** `json-post` runs pinned to 1 core and to 4 cores (`taskset`), for the "competitive on 1, win on 4+" claim. An **equal-core** row runs `fulmine.js` with `cluster: 'auto'` against one express-rs process on the same cores and reports RPS per GiB of RSS.
- **Binary isolation:** the suite copies the release `.node` and `lib/` to a temp snapshot before it starts. Reason: on 2026-12-09 another agent rebuilt a debug binary in the shared tree during a run, and express-rs measured about 3x too slow.
- **Output:** one Markdown table plus `bench/results/*.json` (the existing dashboard format). Columns: RPS, p99, RSS, ratio vs `express`, ratio vs `fulmine`, target, pass/fail. CPU model and `oha` flags print under the table (AGENTS.md rule 3).
- `npm run bench` runs the suite. RX-05 AC-3 consumes it, and the RX-05 plan for `benchmarks/run.mjs` is dropped (see Decisions).

The suite reports a miss. It does not fail the build on a miss: RX-14, RX-15 and RX-16 own closing the gaps.

## Non-Goals

- Closing any performance gap (RX-14, RX-15, RX-16).
- `ultimate-express` as a third competitor. The FR doc names `fulmine.js`. Add it only if a launch reviewer asks.

## Acceptance Criteria

- [ ] AC-1 [local]: `npm run bench` runs all four workloads on `express`, `express-rs` and `fulmine` and prints one table with RPS, p99, RSS and both ratios. proof: `npm run bench` — Evidence: pending.
- [ ] AC-2 [local]: Every route parses its input and serializes a fresh body per request on all three targets. `json-post` rejects an invalid body with 400 on all three. proof: `node --test test/bench/routes.test.mjs` — Evidence: pending.
- [ ] AC-3 [local]: `json-post` reports results for 1 core and 4 cores, and the equal-core row reports RPS per GiB of RSS for both servers. proof: `npm run bench` table rows `json-post@1c`, `json-post@4c`, `equal-core` — Evidence: pending.
- [ ] AC-4 [local]: `alpine-install` records the `npm i` wall time and a served request in `node:22-alpine` for `express-rs`, and the install result for `fulmine.js`. proof: `npm run bench -- alpine-install` — Evidence: pending.
- [ ] AC-5 [local]: The measured row for each of the four FR targets is copied into [functional-requirements.md](../functional-requirements.md) with commit, CPU and flags. proof: diff of `docs/functional-requirements.md` — Evidence: pending.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Positioning suite | `npm run bench` → `bench/workloads.sh` → `bench/workloads-app.mjs` | Extends RX-03 suite; replaces the RX-05 `benchmarks/run.mjs` plan | AC-1 |
| SSE workload | `bench/workloads.sh sse-10k` → `bench/sse-hold.mjs` | Reuses RX-08 script | AC-1 |

## Decisions

- 2026-12-09 (agent): first local head-to-head (scratch harness, not this suite): express-rs vs fulmine.js = hello 0.39x, JSON POST 0.42x, CORS + gzip 0.97x, static 1.41x. Details in PRD-RX-20 Context. This suite replaces that harness.

- 2026-12-09 (agent): one benchmark harness. RX-13 owns `npm run bench`. RX-05 AC-3 runs it unchanged. Reason: two harnesses drift apart and print different numbers.
- 2026-12-09 (agent): the competitor is `fulmine.js`, as the FR doc names it. Reason: it claims "up to 17x" with the same drop-in pitch, so it is the comparison a launch reader makes.
- 2026-12-09 (João, architecture adopted): [dual-lane hybrid](../architecture.md). Until the PRD-RX-22 cutover, every express-rs row runs on both lanes (`LANE=tokio`, `LANE=uv`), so each lane PRD measures its own gain.

## Execution Phases

#### Phase 1: Three targets, four workloads
**Status:** NOT STARTED
**Files:** `bench/workloads.sh`, `bench/workloads-app.mjs`, `bench/sse-hold.mjs`, `package.json`, `test/bench/routes.test.mjs`
**Implementation:** add the `fulmine` target and the `static-br`, `json-post` and `sse-10k` workloads. Add p99 and RSS columns. Wire `npm run bench`.
- [ ] Suite prints the full table for three targets. proof: `node --test test/bench/routes.test.mjs && npm run bench` — covers AC-1, AC-2, AC-3.

#### Phase 2: Alpine install and record
**Status:** NOT STARTED
**Files:** `bench/alpine-install.sh`, `docs/functional-requirements.md`
**Implementation:** build the musl binary, `npm pack` both packages, time `npm i` in `node:22-alpine`, serve one request. Try `fulmine.js` in the same container. Copy the four rows into the FR doc.
- [ ] Alpine row and FR doc numbers recorded. proof: `npm run bench -- alpine-install` — covers AC-4, AC-5.
