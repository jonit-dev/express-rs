# RX-52 — JSON and middleware throughput on the same build

**Status:** DONE 2026-12-11
**Priority:** P1
**Complexity:** 2 (LOW)

## Goal

Measure the remaining distance to 2× Fulmine and Go parity without mixing
hosts or revisions. Test whether reducing JS object construction and
UTF-8 conversion costs helps. Keep each original handler, counter,
validation, middleware and ETag calculation intact.

## Acceptance criteria

- [x] Compare request construction on the stock mixed stack and check response parity.
- [x] Test one-pass reply conversion on JSON POST including Unicode boundaries.
- [x] Record both workloads and their worker rows together, verify the dashboard against the JSON, and report any shortfall.

## Decisions

2026-12-11 — Use the unmodified ec95450 runtime for the combined baseline.
Only promote experiments with repeatable throughput gains. Keep the
2× target open for every row below it.

## Evidence

### Request construction

Ryzen 9 5900X, Node 24.22.1, libuv on CPU 6. Replaced Reflect.construct
with direct per-app constructors in a scratch copy. Five alternating
bench/ab.sh realistic-stack pairs, client 8–11, load 8.55 → 8.53,
oha -c 100 -z 4s after 1 s warm-up. Paired median 1.017×, four wins.

Three more alternating pairs, client CPU 8, load 7.88 → 7.89,
oha -c 100 -n 50000 after -c 100 -n 25000. Each first reply matched
the original body and all headers except Date. All 300,000 measured
responses were HTTP 200. perf stat on the main thread only.

| Median | Current | Direct |
| --- | ---: | ---: |
| User instructions/request | 278,612 | 277,472 |
| User cycles/request | 242,614 | 240,645 |
| Requests/s | 15,345 | 15,273 |
| p99 ms | 11.86 | 12.17 |

Discarded. Direct construction lost all three follow-up throughput pairs.

### One-pass reply conversion

A scratch libuv build read short strings into a 256-byte allocation,
falling back to the normal conversion when a multibyte character might
have been truncated. The JSON dispatch suite passed 12 with one skip.
The added trial checked 48 combinations of ASCII and two-, three- and
four-byte characters around the boundary and at 4 KiB. Body, byte length
and ETag matched. No ordinary reply frames were used.

Ryzen 9 5900X, Node 24.22.1, server CPU 6, client 8–11, libuv JSON POST.
Seven alternating bench/ab.sh pairs at load 9.45 → 11.78, oha -c 100 -z 4s
after 1 s warm-up. Paired median 1.010×, four wins. The first baseline
was unusually slow. Three alternating perf stat pairs at load 12.52 → 12.32,
oha -c 100 -n 300000 after -c 100 -n 100000. All 1,800,000 responses
returned HTTP 201. First response bodies and non-Date headers matched.

| Median | Current | Single pass |
| --- | ---: | ---: |
| Main-thread user instructions/request | 26,179 | 25,777 |
| Main-thread user cycles/request | 13,483 | 13,600 |
| Requests/s | 131,714 | 132,441 |
| p99 ms | 1.45 | 1.43 |

Discarded. The small instruction saving did not reduce median cycles.
Keep napi-rs conversion and avoid extra unsafe code.

### Desktop one-core cross-check

AMD Ryzen 9 5900X, load 10.43 → 7.04, Node 24.22.1, ec95450, auto,
server CPU 6, client 8–11. JSON POST, three alternating pairs with the
stock body, origin and content type. oha -c 100 -z 8s -w after -c 50 -z 2s.
Median throughput was 127,394 vs 62,412 req/s (2.04× Fulmine), median
p99 1.52 vs 2.25 ms. Three more express-rs runs with -q 76436 at 60%
of its median delivered 76,416 req/s and 1.41 ms median p99. All nine
measurements returned only HTTP 201 with empty error distributions.
This is a same-host cross-check. The dashboard file uses the Intel host.

### Checks

The tracked snapshot excluded three unrelated untracked result files.
The first npm run check on CPUs 1–4 failed the Brotli offload timing
assertion. The isolated debug test also failed on CPUs 6–9. The full
retry there passed with a high idle p99. It passed 48 Rust, 447 default,
164 libuv and 284 Express tests, with 10/1/169 skips in the Node suites.
Treat that latency check as unstable on this host.

Release compatibility passed 1261/1261 on each lane. JSON dispatch and
fairness passed 13 Tokio and 12 libuv tests with one libuv skip.
The largest timer gaps were 14 and 15 ms respectively on Ryzen 9 5900X
using the loop-fairness fixture. Dashboard tests passed 10/10.

A separate scratch probe passed large byte arrays directly to the
existing Rust reply method to avoid a second Buffer copy. Ryzen 9 5900X,
CPUs 1–4, Node 24.22.1, release, six alternating pairs of
node --test test/native/offload.test.mjs, load 19.14 → 18.76 for the
first three and 16.49 → 17.40 for the rest. The fixture makes three
concurrent Brotli downloads and measures serial hello requests. The
baseline passed once and the probe three times. Neither was reliable.
Kept the existing batch semantics. No runtime or workload changes.

### Same-build dashboard comparison

Intel i7-1360P, Node 24.22.1, auto. RUNS=3 DUR=8 RECORD=1 bash
bench/workloads.sh json-post realistic-stack. Each target used
oha -c 100 -z 8s -w after -c 50 -z 2s. Median of three interleaved
runs. Server CPU 0 or 0,2,4,6 with client 8–11 for pinned rows.
The ordinary middleware row was unrestricted. The desktop built the
Go helper from the same checkout. The laptop ran all four servers
and the client. Package temperature sampled at 62°C before starting
and up to 100°C during the run. Thermal throttling is possible.

[Recorded run](../../../bench/results/20261212-005218-workloads-ec95450.json) at load 11.6.
Zero reported request errors. Ratios compare raw requests per second.

| Workload | express-rs | Fulmine | Go | vs Fulmine | vs Go |
| --- | ---: | ---: | ---: | ---: | ---: |
| JSON POST 1 core | 222,255 | 126,898 | 92,217 | 1.75× | 2.41× |
| JSON POST 4 cores | 204,908 | 123,061 | 216,119 | 1.67× | 0.95× |
| JSON POST 4 workers | 267,869 | 239,102 | 214,135 | 1.12× | 1.25× |
| Middleware | 46,421 | 49,076 | 89,740 | 0.95× | 0.52× |
| Middleware 4 workers | 89,159 | 136,726 | 129,562 | 0.65× | 0.69× |

All five miss 2× Fulmine. Both ordinary JSON rows missed 5× Express.
The largest gap is the four-worker middleware stack. Chromium selected
ec95450 by default. Its latest workload object matched the original JSON
and all five express-rs rates appeared in the expanded cards. The new
result passed Biome separately after the tracked-tree gate.
