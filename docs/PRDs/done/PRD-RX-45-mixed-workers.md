# RX-45 — Mixed middleware on equal cores

**Status:** DONE 2026-12-11

## Goal

Measure the existing opt-in worker pool with real middleware against Fulmine
cluster and Go on the same cores. Preserve the default process comparison.
Separate raw throughput, latency and memory efficiency to assess how much
of the gap comes from running one JavaScript event loop.

## Acceptance

- [x] Run the same application and inputs on the ordinary and worker rows.
- [x] Report both hosts with CPU affinity, RSS, errors, throughput and p99.
- [x] Verify the dashboard renders both results without combining their memory or ratios.
- [x] Run the repository gate and keep the existing runtime unchanged.

## Decisions

2026-12-11 — Keep the RX-28 opt-in deployment model. Changing defaults would
affect shared state, connection pools and the lifetime of user applications.

2026-12-11 — Add realistic-stack to the existing equal-core suite. Reuse
the exact same workload arguments. Keep worker results outside the ordinary
RSS median. Show RPS per GiB and raw RPS together so a loss on either axis
stays visible. Count errors from the worker rows too. No memory limit is
imposed. Existing JSON and hello worker keys remain readable.

2026-12-11 — On the Intel i7-1360P, CPUs 0–3 are four logical threads on
two physical cores. The standard suite already selected separate cores via
lscpu. Run the additional Intel worker comparison with CPUs 0,2,4,6 as well.
Do not interpret earlier Intel taskset 0–3 probes as four physical cores.

## Evidence

[Mixed-worker comparisons](../../performance-log.md#rx-45--mixed-middleware-and-four-workers-2026-12-11).
The new dashboard test first failed on the missing worker row and then on
the missing throughput ratio. It now checks the core count, the two ratios,
the separate ordinary RSS and inclusion of worker errors. All nine dashboard
tests and the production build passed. Chromium showed both new worker cards
and the previous JSON worker card with distinct raw RPS and RPS per GiB.
The benchmark passed bash -n and recorded zero errors on both hosts.

The tracked snapshot passed npm run check with 48 Rust, 441 default, 164
libuv and 279 Express passes (10/1/168 Node skips). It excluded three unrelated
untracked results. No server runtime or benchmark application code changed.
The efficiency target failed on both hosts. The joint RPS and RPS per GiB
view shows that lower worker RSS alone does not close the throughput gap.
Transport results differ by host. Keep worker count opt-in and lane selection
unchanged.
