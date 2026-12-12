# PRD-RX-39 — Resident memory with middleware

**Status:** DONE 2026-12-11
**Owner:** Agent
**Depends on:** RX-38

## Goal

Explain the 178 MiB realistic-stack sample. Reduce resident memory on the unchanged
middleware stack while keeping throughput above Fulmine and preserving Express behavior.

## Acceptance

- [x] Compare the stock workload with per-second heap, RSS and request counters under load and at idle.
- [x] Isolate the largest avoidable allocation. Require a regression test and a measured reduction
  with at least 95% of baseline throughput before shipping a runtime change.
- [x] Run the stock interleaved comparison, compatibility checks, loop fairness and load gate.

## Decisions

2026-12-11 — Keep allocator and GC experiments out of the shipped server and dashboard runs.

2026-12-11 — Leave Node's defaults alone. A library cannot choose a GC budget for the
entire application. Expose workload scope on the dashboard and document the deployment trade-off.
The dashboard test first failed because neither the workload name nor count was visible.
All eight tests and the dashboard build passed. Chromium showed realistic-stack and 178 MiB
on the original run.

## Evidence

[Measurements and rejected experiments](../../performance-log.md#2026-12-11--rx-39-realistic-stack-rss).
On Ryzen 9 5900X, Node 24.22.1, oha -c 100 -z 30s -w twice after -c 50 -z 2s,
process RSS reached 210 then 213 MiB. V8 physical heap reached 128 MiB. Two diagnostic
collections after each window left 8 MiB of JS objects and zero live request handles.
This separates heap expansion from live requests over a minute. Hours-long growth remains unverified.

With stock Node, Ryzen 9 5900X, three interleaved oha -c 100 -z 8s -w runs,
express-rs used 166 MiB and reached 23,157 req/s (1.15× Fulmine, 0.31× Go).
The updated card showed 166 MiB in Chromium. The number still reflects stock Node.
The release and benchmark code are unchanged since RX-38. Its bridge gate passed
with zero errors and -0.5% drift (Ryzen 9 5900X, three runs, oha -c 500 -z 30s -w).

For deployment, the i7-1360P at oha -q 15000 -c 100 -z 10s -w over three pairs
gave 147 → 122 MiB with --max-semi-space-size=8. Median p99 stayed at 11.9 ms.
Mixed middleware passed with this option on both lanes and on Express. The abort tests
passed and loop fairness measured a 12 ms maximum gap. The compatibility run from a
hidden scratch directory failed on downloads and timed out (802/808 on each lane).
Both lanes passed 1261/1261 with the same flag from the project checkout.

The tracked snapshot passed npm run check (47 Rust, 433 default, 164 libuv and 272
Express tests passed, 10/1/167 Node skips). The snapshot excludes three unrelated untracked
benchmark results, one of which fails formatting in the shared checkout.
