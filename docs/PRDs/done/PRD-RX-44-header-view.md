# RX-44 — Request header allocation and freshness

**Status:** DONE 2026-12-11

## Goal

Reduce setup work for lazy request headers on mixed middleware. Preserve
per-request ownership, conditional GETs and ordinary JavaScript object operations.

## Acceptance

- [x] Reproduce freshness and object integrity behavior against Express and verify lazy reads.
- [x] Compare allocations, latency, throughput and RSS with c4543c1 under the same middleware.
- [x] Verify compatibility, repository checks, fairness and the bridge for retained runtime changes.

## Decisions

2026-12-11 — Measure the unchanged middleware stack before considering any eager reads.

2026-12-11 — Use one request-local handler with shared proxy methods. A replacement
clears the request's reference to its original view. Preventing extensions first
materializes the target so freeze and seal can inspect real own properties.
Use the existing header bloom before fetching the array-valued Set-Cookie header.
Keep each request's cache private to its handler and retain lazy native access.

## Evidence

[Allocation and load comparisons](../../performance-log.md#rx-44--request-header-allocation-and-freshness-2026-12-11).
Express passed both new parity cases. The baseline returned 200 instead of 304
for a replacement header object from a conditional request and raised TypeError
while freezing headers. The absent Set-Cookie assertion failed on the baseline
because it materialized the entire header list. All three passed after the change.
The targeted suites passed 23/23 on both transports, 17 passed with six skips
on Express. Both compatibility reports passed 1261/1261. The fairness test
passed with a maximum gap of 23 ms on Ryzen 9 5900X.

The tracked snapshot passed npm run check (48 Rust, 441 default, 164 libuv and
279 Express tests passed, 10/1/168 Node skips). It excluded three unrelated
untracked results. The bridge gate passed with zero errors and +0.2% RSS drift
on Ryzen 9 5900X, load 14.1, three runs, oha -c 500 -z 30s -w.

2026-12-11 — Keep the shared methods for the correctness fixes and consistent
short-window memory reduction in Intel pairs. On Intel i7-1360P, load 1.63,
one realistic-stack pair at oha -q 30000 -c 100 -z 120s gave 222.5 → 153.5
MiB in the last 30 seconds. No long-term stability claim. The Ryzen throughput
regression in the first run did not repeat in either seven-pair comparison.
The dashboard tests passed 8/8 and the build passed. Chromium showed the
updated realistic-stack throughput, RSS and the missed Fulmine target.
