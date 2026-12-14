# PRD-RX-58 — 2x fulmine per CPU core, measured honestly

**Status:** IN PROGRESS
**Priority:** P0 — replaces the "2x fulmine RPS" target of the dashboard.
**Complexity:** 3 — dashboard model, bench harness, then engine work found by profiles.
**Owner:** Agent
**Depends on:** RX-25 (CPU per request in `bench/workloads.sh`), RX-28 (equal-core rows).

## Context

The dashboard ranked rows by RPS against fulmine with a 2x target. The 2026-12-14 laptop run
(`bench/results/20261214-090106-workloads-e99eef66.json`, i7-1360P, `oha -c 100 -z 10s -w`, median of 3) shows why
that target is not honest:

| Row | express-rs RPS / µs per req / cores | fulmine RPS / µs per req / cores |
|---|---|---|
| hello (unpinned) | 266,911 / 24.8 / 6.6 | 179,549 / 5.6 / 1.0 |
| validate-shape (unpinned) | 343,936 / 21.9 / 7.5 | 130,660 / 7.7 / 1.0 |
| json-post@1c (pinned) | 204,942 / 4.9 / 1.0 | 121,844 / 8.2 / 1.0 |
| json-post@4c (pinned) | 200,244 / 15.3 / 3.1 | 120,125 / 8.4 / 1.0 |
| equal-core json-post (4 cores) | 264,850 / 7.45 / 2.0 | 234,939 / 12.5 / 2.9 |

- Unpinned RPS ratios reward the server that burns more cores. Per request, fulmine uses 3-4x less CPU there.
- json-post@4c burns 3x the CPU of @1c for the same RPS: idle-core waste.
- All three servers stop at 260-280k on equal-core hello: probably the load-generator ceiling (unverified).

## Solution

CPU per request (`cpuUsPerReq`: utime + stime of the server's session over the timed run, per answered request) is
the primary target of every row: express-rs at no more than half of fulmine's CPU per request (a 2.00x ratio). RPS,
p99 and memory need parity (1.00x). Errors and compat stay gates. The dashboard shows the cores each side burned
(RPS x µs per request), so an unpinned row cannot hide a core-count win.

## Non-Goals

- New user API (owner rule 2026-12-12: wins come from the engine).
- Reaching 2x fulmine RPS on a rig whose load generator caps near 280k.

## Acceptance Criteria

- [x] AC-1 [local]: "Fix next" ranks by the CPU-per-request gap to the 2x target, RPS second. proof: `cd dashboard && npm test` — Evidence: 2026-12-14, red first (4 of 14 fail), then 14/14 pass. On the live dashboard (`localhost:5174`), Fix next reads: 1. json-post@4c 0.55x (15.3 vs 8.4 µs/req), 2. json-post@1c 1.68x, 3. equal-core json-post 1.68x.
- [x] AC-2 [local]: Each row shows the cores each side burned. proof: `cd dashboard && npm test` — Evidence: 2026-12-14, test "each row shows the cores each side burned" passes; live card: "cores burned: express-rs 3.1 · Express 1.0 · fulmine.js 1.0 · Go 3.7" on json-post@4c.
- [ ] AC-3 [laptop]: A clean-tree baseline run records every row's CPU per request. proof: `bench/workloads.sh` result JSON with `dirty: false`.
- [ ] AC-4 [laptop]: json-post@4c CPU per request is no more than 1.2x the @1c figure. proof: `bench/workloads.sh json-post`.
- [ ] AC-5 [laptop]: Every tier 1-2 row reaches 1.5x, then 2x, fulmine CPU efficiency, with zero errors and p99 no worse than fulmine. proof: `bench/workloads.sh`.
- [ ] AC-6 [local]: `bench/gate.sh` and `test/gc/loop-fairness.test.mjs` stay green; `npm run check` passes.

## Decisions

- 2026-12-14 (owner via `/goal`, agent proposal): replace the "2x fulmine RPS" target with "2x fulmine CPU efficiency
  per request, parity elsewhere". Reason: RPS ratios on unpinned rows reward core count, and the laptop load generator
  caps near 280k, so 2x RPS on equal-core rows cannot be measured.
- 2026-12-14 (agent): tier 3 rows (hello, hello-pure, validate-shape, equal-core hello) keep their editorial tier, so
  they stay out of Fix next unless they fail the Express gate. They still show CPU per request and cores burned in the
  tier 3 list. Phase 3 works on them by profile, not by dashboard rank.

## Execution Phases

### Phase 1 — honest dashboard
**Status:** IN PROGRESS
- [x] CPU per request is the primary Fix next metric; cores burned are shown. proof: `cd dashboard && npm test` — Evidence: AC-1, AC-2. Gate: `npm run lint` exit 0; the rest of `npm run check` (cargo tests, build, node tests) was not run because no Rust or `lib/` file changed.
- [ ] Clean-tree baseline on the laptop. proof: result JSON.

### Phase 2 — stop the idle-core waste (json-post@4c)
**Status:** TODO

### Phase 3 — close the hello and validate-shape gap
**Status:** TODO
