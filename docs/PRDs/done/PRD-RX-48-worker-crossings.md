# RX-48 — Worker dispatch cost

**Status:** DONE 2026-12-11

## Acceptance

- [x] Attribute native request calls in realistic-stack with four workers.
- [x] Test the highest-cost removable work with the real middleware and fresh payloads.
- [x] Verify any retained runtime change against Express, both transports, fairness and the bridge gate.

## Decisions

2026-12-11 — Measure calls including argument conversion before choosing a
change. Use stock Node 24.22.1. Keep 2× Fulmine raw throughput as the goal.

## Evidence

Intel i7-1360P, server 0,2,4,6, four libuv workers, client 8–11, load
1.82. Stock realistic-stack at oha -c 100 -z 10s -w. Instrumented
Request methods and flushReplies with process.hrtime.bigint in each
isolate. All 1,023,035 responses returned HTTP 200. Per response the
two header calls totaled 1.345 µs, remoteAddress 0.495 µs, watchAbort
0.382 µs and the flush 2.030 µs. Includes wrapper and timing overhead.
The earlier probe counted only Request methods and found no direct
reply calls because all synchronous replies used flushReplies.

2026-12-11 — A scratch direct-send variant removed runReplies on libuv.
Same Intel layout, load 4.20, five alternating pairs, oha -c 100 -z 5s
after one second warm-up. 76,701 → 77,827 req/s, paired 1.018×, p99
5.32 → 5.19 ms. Keep the shared flush contract and failure handling.
Test allocation during conversion of the owned response head instead.

### Response header storage

2026-12-11 — Tried sharing the response's owned header string with
HeaderValue via Bytes::slice_ref. The test failed on the original pointer
and passed after the change, including duplicate cookies, a colon in a
value, an empty value and an invalid carriage return. Focused tests for
Helmet, HTTP/2, streaming and batches passed 29 libuv, 31 Tokio and 11
Express with 2/0/20 skips. Release build, five rotating realistic-stack
pairs at oha -c 100 -z 5s after 1 s warm-up against 7a0dacf.

| Host | Server | Client | Load | req/s before → after | Paired | p99 ms |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| Intel i7-1360P | 4 libuv workers 0,2,4,6 | 8–11 | 3.82 | 82,607 → 79,307 | 1.003× | 3.55 → 4.95 |
| Intel i7-1360P | Tokio 0,2,4,6 | 8–11 | 2.64 | 46,265 → 46,061 | 0.999× | 3.66 → 3.66 |
| Ryzen 9 5900X | 4 libuv workers 0–3 | 4–7 | 9.97 | 49,527 → 50,139 | 1.012× | 4.94 → 5.02 |

Ryzen 9 5900X, load 9.65 → 8.50, one libuv process on CPU 6, client
on 8. Three rotating rounds with perf stat on the main thread only,
oha -c 1 -n 12000 after an identical warm-up. All responses HTTP 200.
Median user instructions per request 349,732 → 347,960 (−0.51%).
Fulmine used 218,770. Reverted the experiment and its implementation
test. No consistent throughput gain and Intel worker p99 increased.

### Native profile

Ryzen 9 5900X, load 8.22 → 11.68, libuv on 6 and client 8–11, oha
-c 100 -z 10s -w after -c 1 -n 12000. perf record -F 2600 -e cycles:u
on each main thread with --perf-basic-prof. Baseline 137,339 successful
responses and Fulmine 230,913. The express-rs addon accounted for 21.34%
of samples vs 2.43% for Fulmine's uWS addon. These shares use different
denominators and exclude work attributed to Node and libc.

## Decisions on ETags

2026-12-11 — With symbols retained on the same Ryzen layout and flags
(load 9.75 → 9.90, 131,102 HTTP 200), ring's SHA-1 block function was
the largest native symbol at 6.84% of sampled cycles. Both qualification
hosts expose SHA-NI. Supersede the RX-29 dependency choice for ETags:
pin RustCrypto sha1 =0.10.7 for runtime detection on x86 and portable
fallback. Keep ring for WebSocket handshakes and TLS. Hash every reply
from scratch with the same Express weak and strong formats.

### Accelerated digest

The original and candidate Rust digest implementations both matched
independent Node crypto for the added 3,072-byte UTF-8 Buffer. The original
also passed on real Express. Both Rust ETag vectors passed. The focused
ETag, dispatch, batch and Helmet tests passed 33 on libuv, 36 on Tokio
and 24 on Express (3/0/12 skips). The release binary includes SHA1RNDS4.
The crate checks SHA, SSE2, SSSE3 and SSE4.1 support at runtime on x86.
The portable fallback was not measured on a machine without SHA-NI.

Ryzen 9 5900X, load 10.60 → 9.89, libuv server on CPU 6, client on 8.
Three rotating realistic-stack rounds at oha -c 1 -n 12000 after the
same warm-up. All responses HTTP 200. perf stat counted the main thread
in user space. Medians per request follow.

| Server | Instructions | Cycles |
| --- | ---: | ---: |
| 7a0dacf | 349,906 | 292,813 |
| RX-48 | 301,033 | 278,051 |
| Fulmine | 218,815 | 152,311 |

Instructions fell 14.0% and cycles fell 5.0%. This CPU measurement does
not establish throughput or memory efficiency.

Five rotating pairs for each release comparison against 7a0dacf, oha
-c 100 -z 5s after 1 s at the same concurrency. Intel i7-1360P uses
server CPUs 0,2,4,6 and client 8–11, Ryzen 9 5900X uses server CPUs
0–3 and client 4–7. The one-core row uses server CPU 0.

| Host | Workload | Lane | Load | req/s before → after | Paired | p99 ms |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| Intel | realistic-stack | 4 libuv workers | 3.61 | 81,990 → 97,910 | 1.112× | 5.20 → 5.00 |
| Ryzen | realistic-stack | 4 libuv workers | 12.27 | 39,235 → 41,955 | 1.018× | 7.65 → 6.59 |
| Intel | realistic-stack | Tokio | 4.50 | 45,353 → 46,667 | 1.023× | 3.74 → 3.75 |
| Intel | json-post | libuv 1 core | 6.85 | 211,759 → 216,812 | 1.033× | 0.91 → 0.89 |
| Intel | json-post | Tokio 4 cores | 9.66 | 199,906 → 201,809 | 1.010× | 1.34 → 1.34 |

Ratios are medians of within-round throughput ratios. Intel improved
in four of five worker pairs and all five ordinary middleware pairs.
Ryzen improved in three of five worker pairs. The Ryzen estimate is
noisy. Intel four-core JSON POST was effectively flat. The uv and Tokio
compatibility runs each passed 1,261/1,261 and loop fairness passed.

[Bridge gate](../../bench/results/20261212-000713-bridge-gate-7a0dacf.json)
passed on Ryzen 9 5900X at load 13.9 with zero errors, −3.2% RSS drift
and 119,238 vs 19,610 req/s (6.08× Express). Three oha -c 500 -z 30s -w
runs. The runner omits -w in its JSON metadata but sets it on the actual
command. This short test cannot establish hours-long RSS stability.

The tracked snapshot passed npm run check (48 Rust, 444 default, 164
libuv, 282 Express passes, 10/1/168 Node skips). It excluded three unrelated
untracked result files.

### Stock realistic-stack

Node 24.22.1, three interleaved rounds at oha -c 100 -z 8s -w after
-c 50 -z 2s warm-up. Ordinary processes have unrestricted affinity.
Worker rows use the four-core layouts above with four isolates against
Fulmine cluster size four and Go GOMAXPROCS=4. The release addon and
the Go binary matched across machines by SHA-256. RSS is summed over
the server process group after load. No memory cap was imposed.

| Host | Mode | req/s rs / Fulmine / Go | vs Fulmine | vs Go | rs p99 ms | RSS MiB rs / Fulmine / Go |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| [Intel i7-1360P](../../bench/results/20261212-001029-workloads-7a0dacf.json) load 7.7 | Ordinary | 44,912 / 49,228 / 86,479 | 0.91× | 0.52× | 4.10 | 127 / 97 / 22 |
| Intel | Workers | 89,047 / 134,737 / 128,142 | 0.66× | 0.69× | 2.94 | 263 / 403 / 18 |
| [Ryzen 9 5900X](../../bench/results/20261212-001222-workloads-7a0dacf.json) load 14.9 | Ordinary | 28,612 / 19,524 / 69,977 | 1.47× | 0.41× | 6.37 | 126 / 97 / 26 |
| Ryzen | Workers | 45,753 / 85,297 / 76,961 | 0.54× | 0.59× | 5.92 | 233 / 422 / 19 |

Both hosts recorded zero errors. All four raw throughput comparisons
failed the 2× minimum. Worker RPS per GiB reached 1.01× Fulmine on Intel
and 0.97× on Ryzen. Compared with RX-45, Intel four-worker RSS increased
from 250 to 263 MiB. The heavily loaded Ryzen result should be repeated
when quiet. Use the rotating pairs for attribution. Chromium showed both
entries and ranked three production misses on each host.

2026-12-11 — Keep the accelerated digest for the lower measured CPU
work, the paired Intel gains and exact hash parity. No change to the
benchmark routes, V8 flags, middleware or TLS provider.
