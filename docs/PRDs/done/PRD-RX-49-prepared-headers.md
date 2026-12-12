# RX-49 — Prepare constant middleware headers once

**Status:** DONE 2026-12-11

## Goal

Remove repeated JS serialization, bridge copies and Rust validation of the
same Helmet response headers. Retain the original middleware stack, every
dynamic header, per-request logging, body generation and ETag hashing.

## Acceptance

- [x] Verify security headers stay on the wire without crossing as text on every synchronous reply.
- [x] Test mixed routes, overrides, removal, streaming, deferred sends and per-request directives.
- [x] Compare both hosts on realistic-stack. Verify compatibility, fairness, bridge and repository gates before retaining a change.

## Decisions

2026-12-11 — RX-42 showed that prejoining in JS alone did not help. Test
moving validation and parsing of constant fields to setup. Keep the
ordinary text path for anything outside the supported shape.

2026-12-11 — A batch can reference one set of prepared headers. Each frame
indicates whether it uses them. Replies with other policies or changes to
the prepared fields carry their full text. A second Helmet layer, direct
or deferred replies, streams and dynamic directives keep the fallback.
The addon owns the parsed names and values, which each in-flight reply
holds through an Arc. No response body or dynamic header is reused.

## Evidence

The initial regression test found X-Frame-Options in the per-request text.
After the release build it no longer appeared there, and was present on
the wire alongside a dynamic field. One dispatch finished three requests
with two different policies and a plain response. Deferred and streamed
replies also matched. The Helmet file passed 11/11 on each transport and
3/3 on Express with eight implementation-specific skips.

Ryzen 9 5900X, load 10.82 → 9.91, libuv server CPU 6, client CPU 8.
Three rotating pairs of the stock realistic-stack at oha -c 1 -n 12000
after the same warm-up. All responses HTTP 200. perf stat on the main
thread in user space measured median instructions per request 301,407
→ 283,244 (−6.0%), cycles 280,258 → 268,005 (−4.4%).

### End-to-end measurements

Release against 113d4da on the unchanged realistic-stack. Rotating pairs
at oha -c 100 -z 5s after one second warm-up. Intel i7-1360P runs on
0,2,4,6 with client 8–11. Ryzen 9 5900X runs on 0–3 with client 4–7.
Paired ratios are medians of same-round throughput ratios.

| Host | Mode | Pairs | Load | req/s before → after | Paired | p99 ms |
| --- | --- | ---: | ---: | --- | ---: | --- |
| Intel | 4 libuv workers | 7 | 4.55 | 85,222 → 93,298 | 1.055× | 5.04 → 5.00 |
| Ryzen | 4 libuv workers | 5 | 12.16 | 44,999 → 45,495 | 1.014× | 6.26 → 5.94 |
| Intel | Tokio | 7 | 3.82 | 46,840 → 48,235 | 1.030× | 3.77 → 3.61 |

2026-12-11 — Before final qualification, restored the original ordering
of dynamic header serialization and Buffer snapshotting. Validate header
names and values through Node during both setup probes, falling back to
the original package on invalid input. The release builder generated the
binding declarations and loader from the Rust API.

Focused batch, streaming, ETag, HTTP/2, middleware, JSON dispatch and
Helmet tests passed 55 libuv, 58 Tokio and 35 Express (3/0/23 skips).
Both transports passed compatibility 1,261/1,261. Loop fairness passed.

[Bridge gate](../../bench/results/20261212-002143-bridge-gate-113d4da.json)
passed on Ryzen 9 5900X at load 20.5, oha -c 500 -z 30s -w, three
runs. Zero errors, +0.9% RSS drift, 112,204 vs 19,003 req/s or 5.90×
Express. This separate gate does not measure the middleware stack.

### Final stock comparison

[Intel i7-1360P](../../bench/results/20261212-002309-workloads-113d4da.json)
load 9.4, Node 24.22.1 at oha -c 100 -z 8s -w after -c 50 -z 2s,
three interleaved rounds with the final code. Ordinary processes were
unrestricted. The four-worker layout used CPUs 0,2,4,6 and client 8–11.
Go was built from this checkout on Ryzen. Zero errors.

| Mode | rs / Fulmine / Go req/s | vs Fulmine | vs Go | p99 ms rs / Fulmine / Go | RSS MiB rs / Fulmine / Go |
| --- | --- | ---: | ---: | --- | --- |
| Ordinary | 45,699 / 49,291 / 86,528 | 0.93× | 0.53× | 4.1 / 2.3 / 6.8 | 128 / 98 / 23 |
| Workers | 92,634 / 137,253 / 129,877 | 0.67× | 0.71× | 2.5 / 1.6 / 2.9 | 256 / 410 / 17 |

Chromium showed both raw ratios and worker throughput per GiB at 1.08×
Fulmine. Both raw throughput rows failed the 2× minimum. RSS is a snapshot
after load with no memory cap. No sustained memory reduction established.

The tracked snapshot passed npm run check with 48 Rust, 447 default,
164 libuv and 284 Express passes (10/1/169 Node skips). It excluded the
three unrelated untracked results. Debug and release generated identical
binding declarations and loader. The final workload JSON was checked
separately after the run.

2026-12-11 — Keep the change. Lower measured CPU work translated to a
repeatable gain on Intel (six of seven worker pairs and all seven Tokio
pairs). The Ryzen improvement is too small to call reliable.
