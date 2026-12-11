# RX-42 — Helmet header allocation and ordering

**Status:** DONE 2026-12-11

## Goal

Cut temporary header allocations on real middleware stacks while preserving
application writes, removals and repeated Helmet middleware in Express order.

## Acceptance

- [x] Compare header ordering with Express on both transports.
- [x] Profile allocations and compare realistic-stack throughput, latency and RSS against d86fb85.
- [x] Pass repository checks, compatibility, fairness and the bridge gate.

## Decisions

2026-12-11 — Keep the package fallback for dynamic options. Reuse only constant
header text. Each request still executes the middleware chain and builds a fresh response.

2026-12-11 — Reject joining the entire header block in advance and skipping
the removal set for unrelated headers. This combination cut sampled allocations
but increased median mixed-stack RSS in both the short and longer comparison.
Keep only the ordering fix. No allocation reduction is claimed for the final code.

## Evidence

[Allocations and paired measurements](../../performance-log.md#rx-42--helmet-header-allocation-and-ordering-2026-12-11).
The new ordering case passed on Express and failed on d86fb85. An earlier
DENY survived the first Helmet layer. Reapplying Helmet after removal also
needs to restore that header. The fixed suite passed 8/8 on Tokio and libuv,
with the ordering case passing on Express (seven implementation-specific skips).

For the rejected experiment both compatibility reports passed 1261/1261. The out-of-process fairness test
passed with a 21 ms maximum gap on Ryzen 9 5900X.

The Ryzen 9 5900X tracked snapshot passed npm run check with 48 Rust, 438
default, 164 libuv and 276 Express tests passed (10/1/168 Node skips). The
snapshot excluded three unrelated untracked results. The bridge gate passed
with zero errors and +0.1% RSS drift (Ryzen 9 5900X, load 17.4, three runs,
oha -c 500 -z 30s -w).

### Final ordering fix

Both release compatibility reports passed 1261/1261 again. The Ryzen 9 5900X
out-of-process fairness test passed with a 12 ms maximum gap. The first bridge
attempt ended with SIGTERM after the Express runs and produced no result.
The unchanged retry passed all three gates with zero errors and -4.8% drift
on Ryzen 9 5900X, load 20.0, oha -c 500 -z 30s -w, three runs. Dashboard tests
passed 8/8 and the build passed. Chromium showed the final realistic-stack run
and the failed Fulmine target. The broader performance goal stays open.
The final tracked snapshot passed npm run check with the same pass and skip counts as above.
