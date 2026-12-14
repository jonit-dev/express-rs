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
- [x] AC-3 [laptop]: A clean-tree baseline run records every row's CPU per request. proof: `bench/workloads.sh` result JSON with `dirty: false` — Evidence: `bench/results/20261214-190051-workloads-4b51a5c6.json` (table under Baseline).
- [ ] AC-4 [laptop]: json-post@4c CPU per request is no more than 1.2x the @1c figure. proof: `bench/workloads.sh json-post`.
- [ ] AC-5 [laptop]: Every tier 1-2 row reaches 1.5x, then 2x, fulmine CPU efficiency, with zero errors and p99 no worse than fulmine. proof: `bench/workloads.sh`.
- [ ] AC-6 [local]: `bench/gate.sh` and `test/gc/loop-fairness.test.mjs` stay green; `npm run check` passes.

## Baseline (2026-12-14, `4b51a5c6`, clean tree)

i7-1360P (16 threads), Node 24, `oha -c 100 -z 10s -w`, median of 3, interleaved targets, run load 9.1. Release
`.node` 6,020,064 B. Lane auto (`lib/lane.js`: uv at 1 core, Tokio above). Zero errors on every row.
Cells: RPS / CPU µs per request / cores burned / p99 ms. Ratio = fulmine CPU per request / express-rs CPU per request
(target 2.00).

| Row | express-rs | fulmine | Ratio |
|---|---|---|---|
| hello | 293k / 22.9 / 6.7 / 0.76 | 189k / 5.3 / 1.0 / 0.81 | 0.23 |
| routes-1000 | 105k / 29.1 / 3.1 / 2.58 | 118k / 8.4 / 1.0 / 1.14 | 0.29 |
| hello-pure | 470k / 15.5 / 7.3 / 0.70 | 185k / 5.4 / 1.0 / 0.88 | 0.35 |
| routes-pure | 497k / 14.6 / 7.3 / 0.67 | 126k / 7.9 / 1.0 / 1.05 | 0.54 |
| validate-shape | 390k / 19.5 / 7.6 / 0.68 | 128k / 7.9 / 1.0 / 0.90 | 0.40 |
| realistic-stack | 46k / 45.6 / 2.1 / 4.67 | 45k / 22.3 / 1.0 / 2.51 | 0.49 |
| static-br | 371k / 20.1 / 7.5 / 0.72 | 24k / 49.0 / 1.2 / 6.63 | 2.43 |
| static-gzip | 368k / 20.2 / 7.5 / 0.74 | 33k / 30.9 / 1.0 / 4.64 | 1.53 |
| json-post@1c | 193k / 5.1 / 1.0 / 1.02 | 115k / 8.7 / 1.0 / 1.69 | 1.69 |
| json-post@4c | 190k / 14.2 / 2.7 / 1.55 | 112k / 9.0 / 1.0 / 1.70 | 0.64 |
| api | 76k / 83.0 / 6.3 / 2.52 | 33k / 30.1 / 1.0 / 3.42 | 0.36 |
| dynamic-gzip | 9k / 341.7 / 3.2 / 14.33 | 4k / 271.9 / 1.0 / 32.73 | 0.80 |
| dynamic-br | 9k / 418.2 / 3.8 / 18.00 | 4k / 265.1 / 1.0 / 33.79 | 0.63 |
| equal-core hello | 287k / 7.9 / 2.3 / 8.14 | 290k / 7.1 / 2.1 / 8.15 | 0.89 |
| equal-core validate | 270k / 7.8 / 2.1 / 8.16 | 250k / 10.4 / 2.6 / 8.17 | 1.33 |
| equal-core stack | 97k / 40.9 / 4.0 / 2.25 | 135k / 29.6 / 4.0 / 1.68 | 0.73 |
| equal-core json-post | 271k / 7.1 / 1.9 / 8.16 | 238k / 12.3 / 2.9 / 8.17 | 1.73 |

Reading: every unpinned row runs the Tokio lane and burns 2-7.6 cores. The pinned 1-core row (uv lane) is the only
single-process row at target. Equal-core rows all show p99 near 8.15 ms on every server: the client is the limit
there, so their RPS ratio says nothing (CPU per request still does).

## Decisions

- 2026-12-14 (owner via `/goal`, agent proposal): replace the "2x fulmine RPS" target with "2x fulmine CPU efficiency
  per request, parity elsewhere". Reason: RPS ratios on unpinned rows reward core count, and the laptop load generator
  caps near 280k, so 2x RPS on equal-core rows cannot be measured.
- 2026-12-14 (agent): tier 3 rows (hello, hello-pure, validate-shape, equal-core hello) keep their editorial tier, so
  they stay out of Fix next unless they fail the Express gate. They still show CPU per request and cores burned in the
  tier 3 list. Phase 3 works on them by profile, not by dashboard rank.
- 2026-12-14 (agent): Phase 2 negative — uv at any core count rejected; keep `CROSSOVER = 1` (lib/lane.js unchanged).
  The uv lane cuts CPU per request on every unpinned row (0.26x-0.68x of Tokio) but runs all HTTP on the V8 thread,
  so RPS drops below fulmine on hello (0.90x) and realistic-stack (0.71x) and p99 rises above fulmine on the same
  rows; the goal's gate requires RPS and p99 parity with fulmine. Evidence: the uv-vs-Tokio table under Phase 2
  (`bench/results/20261214-192457-uv-lane-4b51a5c6.log` vs `bench/results/20261214-190051-workloads-4b51a5c6.json`).
  AC-4 stays open (json-post@4c 14.2 vs 5.1 µs per request = 2.78x).

## Execution Phases

### Phase 1 — honest dashboard
**Status:** DONE 2026-12-14
- [x] CPU per request is the primary Fix next metric; cores burned are shown. proof: `cd dashboard && npm test` — Evidence: AC-1, AC-2. Gate: `npm run lint` exit 0; the rest of `npm run check` (cargo tests, build, node tests) was not run because no Rust or `lib/` file changed.
- [x] Clean-tree baseline on the laptop. proof: result JSON — Evidence: AC-3.

### Phase 2 — stop the idle-core waste (json-post@4c)
**Status:** NEGATIVE 2026-12-14 — the goal's gate (uv lower CPU per request on every row, RPS >= fulmine, p99 <=
fulmine) fails; `CROSSOVER = 1` stays. No code, test or gate change.

#### uv lane vs Tokio lane (2026-12-14, `4b51a5c6`)

Same commit, same snapshot of `lib/` and the same release `.node` (6,020,064 B): i7-1360P (16 threads), Node v24.22.1,
`oha -c 100 -z 10s -w` (warm-up `-c 50 -z 2s`), median of 3, interleaved targets, zero errors on every row.

- Tokio lane: `bench/results/20261214-190051-workloads-4b51a5c6.json` (`LANE=auto`, load 9.1; unpinned rows run Tokio).
- uv lane: `bench/results/20261214-192457-uv-lane-4b51a5c6.log` (`LANE=uv RECORD=0`, load 12.3).

Cells: RPS / CPU µs per request / p99 ms. The equal-core rows (workers=4, `isolates = 4`) already picked uv in the
Tokio run, so for them the two columns are the same lane run twice (control, within 2% RPS and 0-10% CPU per request).
Fulmine is the interleaved fulmine of the uv run (`LANE=uv` makes only express-rs change lane).
Gate = uv CPU per request lower than Tokio, uv RPS >= fulmine, uv p99 <= fulmine.

| Row | Tokio lane | uv lane | uv/Tokio RPS | fulmine (uv run) | uv gate |
|---|---|---|---|---|---|
| hello | 293k / 22.9 / 0.76 | 169k / 5.9 / 1.1 | 0.58x | 188k / 5.3 / 1.0 | FAIL: RPS 0.90x, p99 1.1 > 1.0 |
| hello-pure | 470k / 15.5 / 0.70 | 219k / 4.6 / 0.9 | 0.46x | 187k / 5.4 / 1.0 | pass |
| validate-shape | 390k / 19.5 / 0.68 | 103k / 8.6 / 4.4 | 0.26x | 81k / 11.1 / 7.5 | pass |
| realistic-stack | 46k / 45.6 / 4.67 | 33k / 31.2 / 3.6 | 0.72x | 46k / 22.0 / 2.4 | FAIL: RPS 0.71x, p99 3.6 > 2.4 (CPU 31.2 vs its 22.0) |
| json-post@1c | 193k / 5.1 / 1.02 | 187k / 5.3 / 1.0 | 0.97x | 111k / 9.0 / 1.8 | pass (uv in both runs: the rule picks uv at 1 core) |
| json-post@4c | 190k / 14.2 / 1.55 | 201k / 5.0 / 1.0 | 1.06x | 115k / 8.8 / 1.7 | pass |
| equal-core hello | 287k / 7.9 / 8.14 | 287k / 8.1 / 8.1 | 1.00x | 288k / 7.3 / 8.1 | FAIL: RPS 0.99x (CPU 8.1 vs its 7.3) |
| equal-core validate | 270k / 7.8 / 8.16 | 265k / 8.6 / 8.2 | 0.98x | 217k / 12.1 / 8.2 | pass |
| equal-core stack | 97k / 40.9 / 2.25 | 97k / 40.0 / 2.8 | 1.00x | 130k / 30.7 / 1.7 | FAIL: RPS 0.74x, p99 2.8 > 1.7 (CPU 40.0 vs its 30.7) |
| equal-core json-post | 271k / 7.1 / 8.16 | 266k / 7.1 / 8.2 | 0.98x | 238k / 12.2 / 8.2 | pass |

Verdict: the CPU-per-request half of the gate holds — the uv lane is lower on every row where it differs from Tokio
(hello 5.9 vs 22.9, hello-pure 4.6 vs 15.5, validate-shape 8.6 vs 19.5, realistic-stack 31.2 vs 45.6, json-post@4c
5.0 vs 14.2 µs). The parity half does not: RPS falls below fulmine on hello (0.90x), realistic-stack (0.71x),
equal-core hello (0.99x) and equal-core stack (0.74x), and p99 rises above fulmine on hello (1.1 vs 1.0),
realistic-stack (3.6 vs 2.4) and equal-core stack (2.8 vs 1.7). Against the Tokio lane the uv lane loses 42% RPS on
hello, 54% on hello-pure, 74% on validate-shape and 28% on realistic-stack; only json-post@4c gains (1.06x RPS,
0.35x CPU per request).

Why: the uv lane serves every request on the V8 thread, so CPU per request falls because one request stops being
spread over several threads, not because less work is done. Its ceiling is one core: 169k on hello against the Tokio
lane's 293k on 6.7 cores. Host load differed (12.3 vs 9.1), so the uv run's fulmine figures sit below the Baseline
(e.g. validate-shape 81k vs 128k); the gate compares uv against the fulmine of its own interleaved run, and the
equal-core control shows the lanes themselves reproduce within 2% RPS between the two runs.

Next lever for AC-4, for the owner: the one row the uv lane wins outright (json-post@4c) is the row where one thread
is enough; the equal-core rows show the uv lane at one isolate per core at 266k RPS / 7.1 µs per request on
json-post with `{ workers: 4 }` (RX-28; p99 8.2 ms on every server there, so the client is the limit). A lane rule
cannot separate the rows (hello and json-post@4c are both plain HTTP/1.1 without native offloads), so Phase 2 has no
honest cutover.

### Phase 3 — close the hello and validate-shape gap
**Status:** TODO
