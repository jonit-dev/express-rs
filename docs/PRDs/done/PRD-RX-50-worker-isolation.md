# RX-50 — Worker isolation on realistic-stack

**Status:** DONE 2026-12-11
## Goal

Determine whether sharing a Node process accounts for the gap to 2×
Fulmine on four cores before investing in a second worker model.

## Acceptance

- [x] Compare four threads with four independent processes on identical server cores and verify all responses succeeded.
- [x] Record paired throughput, p99 and summed RSS on both hosts.
- [x] Decide whether process isolation merits runtime work.

## Decisions

2026-12-11 — Use a disposable copy of 9faa068 with SO_REUSEPORT enabled
for both configurations. Four threads already use it. Force libuv in both
cases and keep the stock workload intact. Alternate order over five pairs.
Require a repeatable throughput benefit on both hosts before pursuing a
process model. The 2× gate still requires the stock comparison with Fulmine.

## Evidence

Node 24.22.1 on both hosts. Each child shared the same server affinity
mask. Each round waited for all four listeners. Stock realistic-stack
GET /api/items/7 with cookie:sid=abc and origin:https://app.example,
oha -c 100 -z 8s -w after -c 50 -z 2s. All timed replies were HTTP 200.
Medians below show threads → processes. Paired is the median of the five
within-round ratios. RSS sums server processes after load and double
counts shared pages. No cap or long-run growth measurement.

| Host | Server / client CPUs | Load start → end | req/s | Paired | p99 ms | RSS MiB |
| --- | --- | --- | --- | ---: | --- | --- |
| Intel i7-1360P | 0,2,4,6 / 8–11 | 0.34 → 5.82 | 93,593 → 92,661 | 0.977× | 2.36 → 2.48 | 305 → 379 |
| Ryzen 9 5900X | 0–3 / 4–7 | 9.48 → 13.56 | 47,343 → 48,210 | 1.024× | 4.75 → 4.79 | 268 → 387 |

2026-12-11 — Keep worker threads. Processes won one Intel pair and four
Ryzen pairs. The small Ryzen gain came with higher summed RSS. Intel
thread throughput ranged from 93,273 to 130,357 req/s, so a comparison
between isolated runs could badly misstate the effect. No runtime change.
This tests process isolation only. It cannot establish an architecture
ceiling or qualify performance against Fulmine.
