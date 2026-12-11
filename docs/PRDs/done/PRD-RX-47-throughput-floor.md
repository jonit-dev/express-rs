# RX-47 — Enforce the Fulmine throughput minimum

**Status:** DONE 2026-12-11

## Acceptance

- [x] Require 2× raw Fulmine throughput for ordinary and equal-core workload comparisons.
- [x] Keep existing efficiency, latency, Express and error checks. Rank a shortfall on either worker metric.
- [x] Verify the boundary on stored and synthetic inputs. Preserve original results.

## Decisions

2026-12-11 — João set 2× as the minimum. Apply it to RPS, including worker
RPS. Keep parity for RPS per GiB and lower-is-better metrics. Show how far
each metric is from its own target. Keep synthetic rows separate.

## Evidence

The new 1.99× test failed before the change. All ten dashboard tests and
the build passed afterward. Chromium showed three misses on the stored
Intel run, including the worker comparison. Feeding the workloads.sh
reporter synthetic ordinary and worker rows at 1.99× and 2.00× produced
five failures and five passes respectively. bash -n passed. The tracked
snapshot passed npm run check (48 Rust, 444 default, 164 libuv, 282 Express
passes, 10/1/168 Node skips), excluding three unrelated untracked results.

Intel i7-1360P, load 4.58 → 7.44, Node 24.22.1, RX-46, four workers or
Fulmine cluster on 0,2,4,6 and client 8–11. Four rotating rounds on the
unaltered realistic-stack, oha -c 100 -z 6s -w after 2 s warm-up at the same
concurrency. All responses HTTP 200. Medians average the middle pair.

| V8 settings on both | express-rs req/s | Fulmine req/s | Ratio | p99 ms, rs / Fulmine |
| --- | ---: | ---: | ---: | ---: |
| Stock | 82,004 | 133,967 | 0.61× | 3.63 / 1.57 |
| --json-stringify-fast-path | 86,365 | 150,838 | 0.57× | 2.76 / 1.53 |

2026-12-11 — Keep stock Node. Both servers gained throughput with the
experimental flag. The relative gap grew. Neither meets the 2× floor.
This is a diagnostic comparison outside the dashboard series.
