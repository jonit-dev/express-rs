# PRD-RX-37 — Beat Go on equal-core dynamic routes

**Status:** IN PROGRESS
**Priority:** P1 — the worker pool needs a repeatable throughput win on dynamic GET and JSON POST.
**Complexity:** 3 → LOW (existing lane choice, existing concurrent workers). Risk override none.
**Owner:** Agent
**Depends on:** RX-28, RX-32

## Context

[RX-28](PRD-RX-28-multi-isolate-worker-pool.md) proved that four isolates can serve a shared port.
[The Go epic](EPIC-beat-go-js-routes.md) calls for scaling dynamic JavaScript.
This follow-up compares requests per second directly. The dashboard's equal-core
ratio measures throughput per GiB, so that ratio alone cannot prove a win.

## Solution

Measure the existing libuv and Tokio implementations with four isolates on four cores.
Use the faster lane for eligible workers when the measurements support it.

## Non-Goals

Keep workers opt-in. Keep closure state local to each isolate, avoid new public flags,
and keep both servers' input parsing, validation and fresh response generation intact.

## Acceptance Criteria

- [ ] AC-1 [local, agent] Four workers beat Go on JSON POST in median raw requests/s with zero errors. Proof via `RUNS=3 DUR=8 RECORD=1 bash bench/workloads.sh equal-core`.
- [ ] AC-2 [local, agent] Four workers beat Go on dynamic hello GET with zero errors in the same run.
- [x] AC-3 [local, agent] The application selects the measured lane in every worker and retains forced lanes, shutdown and single-isolate behavior. Proof via `node --test test/integration/{lane,multi-isolate}.test.mjs`.
- [ ] AC-4 [local, agent] Compatibility, loop fairness and bridge gates stay green. Proof via `npm run check`, `node scripts/compat-report.mjs`, `node --test test/gc/loop-fairness.test.mjs` and `bash bench/gate.sh`.

## Integration Ledger

Application listen options reach lib/express.js and lib/workers.js. The selector in lib/lane.js
chooses the listener in each isolate. Real HTTP clients exercise the result through bench/workloads-app.mjs.

## Decisions

- 2026-12-11 (agent) Use the same four pinned cores for every server. Report p99, RSS and Fulmine cluster alongside Go. Preserve the separate single-isolate targets in RX-32.
- 2026-12-11 (agent) Use the measured one-core crossover per isolate. Only a pool with at least one isolate per available CPU changes lanes. The supervisor passes the pool size to workers because each child reports only one local isolate. Keep static, compression, TLS, unsupported platforms and forced lanes under the existing rules.
- 2026-12-11 (agent) Paired probe on i7-1360P, workers 4, CPUs 0–3, client 8–11, oha -c 100 -z 5s, five pairs. Libuv vs Tokio gained 1.642× on JSON (load 11.86) and 1.203× on hello (load 12.09). JSON p99 rose from 1.93 to 8.15 ms. Repeating with client CPUs 4–7 as in workloads.sh, three pairs at load 8.73 gave 2.308× with p99 2.01 → 1.82 ms. Adding -q 100000 at load 8.46 gave 1.02 → 0.47 ms.
- 2026-12-11 (agent) Before the change the four-isolate fixture with four simulated CPUs started Tokio. After, real HTTP requests across four threads showed no Tokio runtime at four CPUs, one runtime at eight CPUs, and the expected forced lanes. Lane and worker suites passed 19/19 under taskset -c 0-3. Compatibility passed 1261/1261, loop fairness maxGap 21 ms.

- 2026-12-11 (agent) The first automatic lane run at 73eb242, Ryzen 9 5900X load 23.5, oha -c 100 -z 8s -w, three interleaved runs with workers 4, reached 306,616 JSON req/s vs Go 125,715 and Fulmine cluster 159,326. GET was 98,773 vs Go 132,233 and Fulmine 263,757. A test was edited after the snapshot, hence the dirty flag. An experimental build ran on CPU 10 during part of the test. The bridge passed at load 24.6, oha -c 500 -z 30s -w, three runs, zero errors, 0.1% RSS drift and 6.59× Express. A forced libuv probe on i7-1360P at load 12.2 with the same workload flags delivered 267,924 JSON and 226,945 GET vs Go 213,246 and 265,618.
- 2026-12-11 (agent) Extend the synchronous libuv callback to first-layer GET handlers whose only request reads are params and query. Use Express's own matcher and simple query parser. Keep HTTP validators, custom parsing, late param callbacks and already lowered routers on their original path. The initial test caught a regular reply frame. Three existing tests caught an extra JS call when a lowered route fell back. After excluding those routers, 67 targeted tests passed including malformed paths, repeated queries, error order and conditional responses.
- 2026-12-11 (agent) Five paired trials on i7-1360P, workers 4 on CPUs 0–3, client 4–7, oha -c 100 -z 5s. Compared to the previous libuv build, GET improved 1.959× (load 8.69, p99 4.60 → 6.32 ms). JSON POST measured 1.136× (load 12.54, 8.16 → 5.03 ms). Moving the query getter to a shared prototype measured a further 1.081× (load 12.91, p99 5.83 → 5.06 ms). Host throughput varied considerably, so use the recorded three-way run for the Go comparison.

## Execution Phases

1. Compare forced lanes with paired runs. Verify the selected listener through the public listen call.
2. Measure both equal-core workloads, run the gates and record the results.
