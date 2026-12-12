# RX-51 — Native CPU cost on the mixed stack

**Status:** DONE 2026-12-11
## Goal

Find the largest avoidable native cost on realistic-stack against Fulmine.
Keep real middleware, lazy headers, fresh JSON, validators, disconnects and
async context intact. The end-to-end gate remains 2× Fulmine.

## Acceptance

- [x] Compare main-thread cycle samples for the same stock requests.
- [x] Resolve the Rust symbols and test a change against the measured cost.
- [x] Check any retained change on both hosts, both transports, Express compatibility, fairness and the bridge gate.

## Decisions

2026-12-11 — Pin libuv and Fulmine to the same CPU. Count user cycles
separately from wall time. These profiles exclude kernel and helper threads.

## Evidence

Ryzen 9 5900X, Node 24.22.1, CPU 6 serving, CPU 8 driving the unchanged
realistic-stack route with cookie and origin. One libuv isolate vs one
Fulmine process at f6789d9, load 10.40 → 9.11. Each served 160,000 HTTP
200 responses with oha -c 100 -n 160000 after -c 100 -n 30000.
perf record -t PID -e cycles:u -c 600001 with Node JIT maps attributed
16.55% of express-rs main-thread user cycles to its addon vs 1.88% of
Fulmine's to uWS. Total sampled cycles per request were approximately
249k vs 137k. A single profile cannot quantify a stable throughput ratio.

A fresh unstripped release build had different machine code, so collected
a separate profile with the same settings, load 10.89 → 13.68. All
160,000 HTTP 200, no lost samples. SHA-1 led native functions at 1.64%
of main-thread user cycles. Keep hashing every payload. Request::new
took 0.82%, HTTP/1 encoding 0.74%, build_parts 0.49%. Two HeaderMap
append symbols accounted for 0.68%, hashing 0.36%. Those symbols include
other header maps too. No individual Rust function explains the gap.

### Prepared map trial

2026-12-11 — Tested a scratch release copying a prebuilt HeaderMap in
place of inserting each static field. Same CPU layout, Ryzen 9 5900X
load 8.74 → 9.74. Three alternating pairs, oha -c 100 -n 50000 after
-c 100 -n 25000. Both versions used the unstripped release profile.
All 300,000 responses HTTP 200. Before timing each process, compared its
first body byte-for-byte and sorted headers excluding Date with baseline.

| Median | Current | Map clone |
| --- | ---: | ---: |
| Main-thread user instructions/request | 278,827 | 276,948 |
| Main-thread user cycles/request | 246,617 | 251,751 |
| req/s | 14,873 | 14,588 |
| p99 ms | 11.15 | 11.30 |

Discarded. The 0.67% instruction saving did not translate into fewer
cycles or better throughput. Cloning also reordered security fields
relative to dynamic headers. No runtime change retained, so no transport
or bridge requalification. The 2× end-to-end gate remains open.
