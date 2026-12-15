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
- [ ] AC-4 [laptop]: json-post@4c CPU per request is no more than 1.2x the @1c figure. proof: `bench/workloads.sh json-post` — Evidence: 2026-12-14 re-run `bench/results/20261214-204021-workloads-df785483.json`: 14.1 vs 5.0 µs per request = 2.80x, not met (no lane or engine change after the Phase 2 negative).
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

### Baseline re-run after Phase 2 (2026-12-14, `df785483`, clean tree)

Goal step 3: the same rows re-run on the laptop with `RECORD=1`. i7-1360P (16 threads), Node v24.22.1, `oha -c 100 -z
10s -w`, median of 3, interleaved, run load 7.7, release `.node` 6,020,064 B, lane auto, `dirty: false`, zero errors on
every row. Result JSON: `bench/results/20261214-204021-workloads-df785483.json`.

| Row | express-rs | fulmine | Ratio |
|---|---|---|---|
| hello | 290k / 23.0 / 6.7 / 0.77 | 190k / 5.3 / 1.0 / 0.62 | 0.23 |
| routes-1000 | 121k / 26.7 / 3.2 / 2.21 | 129k / 7.7 / 1.0 / 0.86 | 0.29 |
| hello-pure | 470k / 15.6 / 7.3 / 0.67 | 185k / 5.4 / 1.0 / 1.02 | 0.35 |
| routes-pure | 498k / 14.6 / 7.3 / 0.65 | 126k / 8.0 / 1.0 / 0.95 | 0.55 |
| validate-shape | 389k / 19.5 / 7.6 / 0.69 | 128k / 7.8 / 1.0 / 0.89 | 0.40 |
| realistic-stack | 45k / 45.7 / 2.1 / 4.52 | 46k / 22.2 / 1.0 / 2.51 | 0.49 |
| static-br | 371k / 20.2 / 7.5 / 0.71 | 25k / 39.7 / 1.0 / 5.66 | 1.96 |
| static-gzip | 375k / 20.2 / 7.6 / 0.69 | 33k / 30.3 / 1.0 / 3.35 | 1.50 |
| json-post@1c | 198k / 5.0 / 1.0 / 0.99 | 115k / 8.7 / 1.0 / 1.68 | 1.72 |
| json-post@4c | 192k / 14.1 / 2.7 / 1.46 | 116k / 8.8 / 1.0 / 1.67 | 0.62 |
| api | 78k / 82.6 / 6.4 / 2.50 | 33k / 30.2 / 1.0 / 3.23 | 0.37 |
| dynamic-gzip | 9k / 341.0 / 3.2 / 17.50 | 4k / 271.7 / 1.0 / 32.72 | 0.80 |
| dynamic-br | 9k / 415.6 / 3.8 / 15.28 | 4k / 265.8 / 1.0 / 34.45 | 0.64 |
| equal-core hello | 288k / 7.9 / 2.3 / 8.14 | 287k / 7.3 / 2.1 / 8.15 | 0.92 |
| equal-core validate | 270k / 8.0 / 2.2 / 8.16 | 249k / 10.4 / 2.6 / 8.17 | 1.30 |
| equal-core stack | 95k / 39.7 / 3.8 / 4.76 | 133k / 30.0 / 4.0 / 1.54 | 0.76 |
| equal-core json-post | 268k / 7.2 / 1.9 / 8.16 | 238k / 12.0 / 2.9 / 8.17 | 1.67 |

Step 3 verify: json-post@4c **14.1 vs 5.0 µs per request = 2.80x** — FAIL against 1.2x; `dirty: false` and zero
errors pass. The rows reproduce the `4b51a5c6` Baseline within 3% (23.0 vs 22.9, 15.6 vs 15.5, 19.5 vs 19.5, 5.0 vs
5.1, 14.1 vs 14.2, 82.6 vs 83.0 µs/req; equal-core 7.9/8.0/39.7/7.2 vs 7.9/7.8/40.9/7.1), so the number is unchanged
because Phase 2 made no lane or engine change.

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
- 2026-12-14 (agent): Phase 3 profiles recorded with `perf record -e cycles:u -F 497` (flat; `perf_event_paranoid = 2`
  refuses call graphs) on an unstripped release build (`CARGO_PROFILE_RELEASE_STRIP=none`) with
  `node --perf-basic-prof`, server on CPUs 0-3 and oha on 16-23, Tokio lane (the default lane for both rows). No
  engine change in RX-58. api's costs are the per-reply gzip in `src/native/compress.rs encode` (32.7% deflate +
  14.1% `zlib_rs::deflate::init` memset of the fresh state; below the 0.05% floor with `accept-encoding: identity`) and
  `JSON.stringify` (19.8%, `lib/native.js:709 JsonReply.json`); realistic-stack is diffuse (`JSON.stringify` 22.4%,
  `lib/json.js:47 json`; stock JS middleware + V8 ICs 21.9%).
- 2026-12-14 (agent): goal step 3 baseline re-run (`bench/results/20261214-204021-workloads-df785483.json`, dirty
  false, zero errors, load 7.7) reproduces the `4b51a5c6` Baseline within 3% on every row; `json-post@4c` 14.1 vs
  `@1c` 5.0 µs per request = 2.80x, so AC-4 stays open. The re-run was queued behind another session's quiet lock on
  the laptop and started when the machine was free.
- 2026-12-14 (agent): exact per-thread CPU split recorded under Phase 2 (no sampling, `/proc/<pid>/task/*/stat`): the
  Tokio lane's waste is its worker threads (12.74 of 16.43 µs per request at 4 cores; 8.15 of 11.60 at 1 core), not the
  V8 thread (3.4-3.7). Closing AC-4 needs an engine cut in `src/`, which this goal forbids; left for a follow-up PRD.
- 2026-12-15 (agent): Fix next order after the 2026-12-14 baseline (dashboard): 1. realistic-stack (0.49x CPU
  efficiency), 2. api (0.37x), 3. equal-core realistic-stack (0.76x), 4. json-post@4c (0.62x), 5. dynamic-gzip (0.80x).
  No dashboard gate failure: zero errors, compat 1261/1261, no row below Express RPS. The rows look "worse" than the
  2026-12-11 view because the primary metric changed to CPU per request against a 2x target (RX-58 AC-1) and the
  baseline moved from the Ryzen desktop to the i7 laptop; RPS vs fulmine did not regress (hello 0.93x -> 1.53x,
  api 1.95x -> 2.36x, json-post@1c 0.50x -> 1.72x; routes-1000 1.15x -> 0.93x and json-post@4c 1.84x -> 1.67x).
- 2026-12-15 (agent): `src/native/compress.rs encode` now reuses one `flate2::Compress` per (thread, encoding) for
  whole-body gzip/deflate instead of building a fresh `GzEncoder` per reply (the 14.1% state-zeroing cost of the
  Phase 3 api profile); output bytes are unchanged (unit test). Partial row runs go under `bench/results/partial/` so
  the dashboard's latest-run view keeps the full baseline. First gate rerun hung in `ws-native.test.mjs` because the
  shell defaulted to Node 22; on Node 24 `npm run check` is green (75 Rust tests, 547/185/366 Node tests, fail 0).

## Execution Phases

### Phase 1 — honest dashboard
**Status:** DONE 2026-12-14
- [x] CPU per request is the primary Fix next metric; cores burned are shown. proof: `cd dashboard && npm test` — Evidence: AC-1, AC-2. Gate: `npm run lint` exit 0; the rest of `npm run check` (cargo tests, build, node tests) was not run because no Rust or `lib/` file changed.
- [x] Clean-tree baseline on the laptop. proof: result JSON — Evidence: AC-3.

### Phase 2 — stop the idle-core waste (json-post@4c)
**Status:** NEGATIVE 2026-12-14 — the goal's gate (uv lower CPU per request on every row, RPS >= fulmine, p99 <=
fulmine) fails; `CROSSOVER = 1` stays. No code, test or gate change.

Goal steps (RX-58 Phase 2, 2026-12-14):

- [x] Step 1: uv-vs-Tokio table below, citing `bench/results/20261214-190051-workloads-4b51a5c6.json` and
  `bench/results/20261214-192457-uv-lane-4b51a5c6.log`.
- [x] Step 2: gate fails → negative result recorded (below and in Decisions); `lib/`, tests and gates unchanged.
- [x] Step 3: full baseline re-run at `df785483`, `bench/results/20261214-204021-workloads-df785483.json` (dirty:
  false, zero errors; json-post@4c 14.1 vs @1c 5.0 µs per request = 2.80x — verify FAIL, expected after the step 2
  no); table under "Baseline re-run after Phase 2".
- [x] Step 4: realistic-stack and api profiles under Phase 3; each cost has a percentage and a file:function; no engine
  code changed.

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

#### Where the json-post@4c waste sits (2026-12-14, exact per-thread CPU)

Laptop (i7-1360P, load 2.5-4.7, Node v24.22.1), `bench/workloads-app.mjs json-post` as one process, `oha -c 100 -z
10s -w` after a 2 s warm-up, oha on CPUs 8-11; exact CPU from `/proc/<pid>/task/*/stat` utime+stime before and after
the timed run (no sampling), server on CPUs 0,2,4,6 (4-core row) or CPU 0 (pinned rows). One 10 s run each
(+15% of the suite's CPU/req for the 4-core row, which is a median of 3).

| Row (lane) | RPS | total µs/req (cores) | MainThread µs/req | tokio-rt-worker µs/req |
|---|---|---|---|---|
| 4c, auto (Tokio) | 191,281 | 16.43 (3.14) | 3.68 (0.70 core) | 12.74 (2.44 cores) |
| 1c, uv | 198,744 | 5.00 (0.99) | 5.00 (0.99 core) | - |
| 1c, Tokio (forced) | 85,890 | 11.60 (1.00) | 3.44 (0.30 core) | 8.15 (0.70 core) |

Reading: the idle-core waste is on the Tokio worker threads — 12.74 µs per request at 4 cores (2.44 cores) and
still 8.15 µs per request at 1 core, while the V8 thread does 3.4-3.7 µs per request on either count (the uv lane
handles the whole request, socket I/O included, in 5.00 µs on one thread). Worker CPU has to fall from 12.74 to
about 2 µs per request for json-post@4c to reach AC-4's 1.2x (3.68 + 2 ≤ 6.0 µs per request); that is engine work in
`src/`, outside this goal.

Next lever for AC-4, for the owner: the one row the uv lane wins outright (json-post@4c) is the row where one thread
is enough; the equal-core rows show the uv lane at one isolate per core at 266k RPS / 7.1 µs per request on
json-post with `{ workers: 4 }` (RX-28; p99 8.2 ms on every server there, so the client is the limit). A lane rule
cannot separate the rows (hello and json-post@4c are both plain HTTP/1.1 without native offloads), so Phase 2 has no
honest cutover.

### Phase 3 — close the hello and validate-shape gap
**Status:** TODO — profiles of realistic-stack and api recorded 2026-12-14 (below); no engine change in RX-58.

#### Profile: realistic-stack and api (2026-12-14, desktop, `f7e17fc`)

Method: Ryzen 9 5900X (24 threads), Node v24.22.1, load 5.1/8.7/9.5 at the start (other sessions), both rows on the
Tokio lane (auto: api mounts the native compression layer, realistic-stack runs above 1 core). Unstripped release
`.node` (`CARGO_PROFILE_RELEASE_STRIP=none`, 10,685,856 B) in a snapshot of `lib/` + `index.js`; the
`bench/workloads-app.mjs` handlers of `bench/workloads.sh`; server on CPUs 0-3, `oha -c 100 -z 12s -w` on CPUs 16-23
after a 2 s warm-up; `node --perf-basic-prof` (V8 JIT maps) and `perf record -e cycles:u -F 497 -p <pid>` for 10 s.
Flat profile only: `perf_event_paranoid = 2` refuses call graphs. Shares are of all sampled cycles across every
thread of the process (V8 thread + Tokio workers); all replies 200, zero errors. Symbol tables:
`bench/results/20261214-193400-perf-api-f7e17fc.tsv` (12,790 samples; 57,060 rps, p99 4.1 ms, 684,882 replies) and
`bench/results/20261214-193400-perf-realistic-stack-f7e17fc.tsv` (8,391 samples; 40,333 rps, p99 5.1 ms, 484,225
replies). Profile-run RPS is not a benchmark; percentages are of all samples, so symbols under 0.05% each make up the
remainder (6.6% api, 9.7% realistic-stack).

api — top 5 named costs:

| % | Cost | file:function |
|---|---|---|
| 32.7% | gzip deflate on the reply (zlib-rs) | `src/native/compress.rs:223 encode` → `flate2::write::GzEncoder` → `zlib_rs::deflate::algorithm::medium::deflate_medium` 13.1%, `longest_match_help` 5.4%, `flush_block_only` 3.7%, `Heap::pqdownheap` 3.5%, `crc32_braid` 2.2% |
| 19.8% | `JSON.stringify` of the 40-item reply | `lib/native.js:709 JsonReply.json` (lowered route, `lib/native.js:602 run`) → `v8::internal::JsonStringifier::Serialize_<false>` 6.2%, `<true>` 5.6%, `SerializeString` 2.1%, `FastDtoa` 1.2% |
| 14.1% | `memset` of a fresh deflate state per reply (~192 KiB) | `src/native/compress.rs:238 encode` → `flate2::write::GzEncoder::new` → `zlib_rs::deflate::init` (`zlib-rs-0.6.9/src/deflate.rs:336-346` zeroes window, prev, head); absent (under the 0.05% floor) in the same row with `accept-encoding: identity` (control run, 4,820 samples, `bench/results/20261214-193800-perf-api-identity-f7e17fc.tsv`) |
| 8.2% | HTTP transport + our Rust engine | `src/server.rs:1214 handle` 0.85%, `src/request.rs:409 Request::new` 0.80%, `src/server.rs:1091 run_h1_phase` 0.57%, `src/native/compress.rs:160 Compressor::compressible` 0.26%; hyper/http/tokio 4.4% |
| 2.5% | ETag SHA-1 over the reply | `src/etag.rs:8 etag` → `sha1::compress::x86::digest_blocks` 2.54% |

Not in the five: `[unknown]` IP 0, DSO `[unknown]` 5.6% (unattributable: no call graph at `perf_event_paranoid = 2`),
V8 runtime helpers 3.1% (`v8::internal::String::Utf8Length` 0.76%), libc memcpy 2.1%, malloc/cfree 0.8%, V8 builtins
0.9%, JS frames 0.6%.

Reading: 46.8% of api's CPU is the per-reply gzip in `src/native/compress.rs encode` — 32.7% deflate plus 14.1%
zeroing a brand-new deflate state, because `encode()` builds a new `GzEncoder` for every response.

realistic-stack — top 5 named costs:

| % | Cost | file:function |
|---|---|---|
| 22.4% | `JSON.stringify` of the 40-item reply | `lib/json.js:47 json` (`response.json = leanJson(response)`, `lib/express.js:54`) → `v8::internal::JsonStringifier::Serialize_<false>` 6.3%, `<true>` 6.2%, `SerializeString` 2.4%, `FastDtoa` 1.6% |
| 21.9% | the stock middleware stack and the V8 ICs it calls | `node_modules/router/index.js:189 next` 1.3%, `lib/express.js:315 runBatch` 0.9%, `node_modules/cookie/index.js:100 parse` 0.7%, `node_modules/ee-first/index.js:81 onevent` 0.6%, `lib/request.js:127 get` 0.5%; V8 builtins 12.4% (`Builtin:LoadIC` 1.9%, `KeyedLoadIC_Megamorphic` 1.3%, `ProxyGetProperty` 0.6%) |
| 15.8% | V8 runtime helpers under that JS work | `V8 (node): v8::internal::String::Utf8Length` 2.3% (UTF-8 length of V8 strings crossing the napi boundary), `v8::internal::FieldIndex::ForPropertyIndex` 0.73%, `JSObject::RawFastPropertyAt` 0.73%, `(anonymous namespace)::Invoke` 0.40% |
| 9.7% | HTTP transport + our Rust engine | `src/request.rs:409 Request::new` 0.90%, `src/server.rs:1214 handle` 0.83%, `src/server.rs:1534 build_parts` 0.58%, `src/server.rs:1091 run_h1_phase` 0.55%; hyper/http/tokio 5.3% |
| 3.4% | napi boundary (borrow bookkeeping, unwrap) | `napi::bindgen_runtime::native_borrow::register_native_borrow_with_value` 0.79%, `napi_unwrap` 0.48%, `node_napi_env__::can_call_into_js` 0.33%, `NativeBorrowStorage::take_release_work` 0.31% (napi-rs 3.17, per `#[napi]` call) |

Not in the five: `[unknown]` IP 0, DSO `[unknown]` 5.9%, ETag SHA-1 2.9% (`src/etag.rs:8 etag` →
`sha1::compress::x86::digest_blocks` 2.93%), libc memcpy 1.8%, malloc/cfree 1.2%.

Reading: no single hot spot — 22.4% `JSON.stringify`, 21.9% the stock JS middleware (router, cookie-parser, morgan,
ee-first), 15.8% V8 runtime helpers for that JS, 9.7% transport + engine, 3.4% napi. About 10% is our Rust engine and
transport; the rest is V8 serialization and the JS stack the stock packages bring (matches the 2026-12-12
realistic-stack profile in `docs/performance-log.md`).

### Phase 4 — Fix next: engine cuts (started 2026-12-15)
**Status:** IN PROGRESS

#### compress(): reused zlib stream per thread (`aef3def`)

`src/native/compress.rs encode` built a new `GzEncoder`/`ZlibEncoder` (a fresh 192 KiB zlib state, zeroed) for every
whole-body gzip/deflate reply; Phase 3 measured that `memset` at 14.1% of api's CPU, and fulmine.js reuses one zlib
stream with reset (its `reusableCompressor`). One `flate2::Compress` per (thread, encoding) now resets between
replies and copies the finished bytes out; busy/failed encodes fall back to the old one-shot path. Output bytes are
unchanged (unit test compares with a fresh encoder; gzip header, XFL and OS match `GzEncoder`).

Laptop (i7-1360P, Node v24.22.1, `oha -c 100 -z 10s -w`, median of 3, interleaved, zero errors every row,
`dirty: false`, load 9.6 for api and 7.5 for the dynamic rows):

| Row (`aef3def`) | express-rs CPU µs/req | fulmine µs/req | ratio | express-rs RPS | p99 ms (rs / fulmine) | file |
|---|---|---|---|---|---|---|
| api | 58.6 (was 82.6) | 30.2 | 0.51 (was 0.37) | 90,281 (was 77,965) | 1.91 / 3.30 | `bench/results/partial/20261215-030653-workloads-aef3def8.json` |
| dynamic-gzip | 332.2 (was 341.0) | 271.5 | 0.82 (was 0.80) | 9,120 (was 9,309) | 17.0 / 34.9 | `bench/results/partial/20261215-031215-workloads-aef3def8.json` |
| dynamic-br | 416.1 (was 415.6) | 265.3 | 0.64 (was 0.64) | 9,106 (was 9,204) | 18.5 / 34.0 | same |

Reading: api drops 29% in CPU per request (82.6 → 58.6 µs) and gains 16% RPS; the state zeroing was amortized over a
22 KB body on the dynamic rows, which barely move. Partial row runs live under `bench/results/partial/` so the
dashboard's `*.json` latest-run view keeps the full baseline.
