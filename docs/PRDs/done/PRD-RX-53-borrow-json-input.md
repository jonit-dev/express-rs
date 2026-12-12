# RX-53 — Borrow JSON batch input on Tokio

**Status:** DONE 2026-12-11
**Priority:** P1
**Complexity:** 3 (LOW)
**Depends on:** RX-52

## Goal

Reduce work on the V8 thread for JSON POST and eligible GET handlers.
Keep fresh payloads, native ownership, the same handlers and fallback,
and one wake per batch. The throughput goal remains 2× Fulmine.

## Acceptance criteria

- [x] Compare the existing transports on both hosts before changing selection.
- [x] Prove that Rust can supply the original request bytes and that Tokio still delivers Unicode, errors and validators.
- [x] Compare the change to 494ad45 on the same four cores. Keep only a demonstrated saving without a repeatable regression.
- [x] Check the release gate requirement. The candidate was discarded before promotion.

## Decisions

2026-12-11 — Keep automatic selection unchanged. Intel favored libuv in
four pairs. Ryzen favored Tokio in all seven. The previous Intel result
alone cannot establish a general lane advantage.

2026-12-11 — The existing path materializes one Rust String per item and
a temporary vector. Fill the N-API array directly from borrowed UTF-8.
V8 still copies the input. Only after the array is filled does the batch
transfer the requests into its external owner for fallback and replies.

## Evidence

Node 24.22.1, bench/ab.sh json-post, one process pinned to four cores,
seven rotating pairs per comparison, oha -c 100 -z 5s after -c 100 -z 1s.
Ryzen 9 5900X server CPUs 0–3, client 4–7. Intel i7-1360P server CPUs
0,2,4,6, client 8–11. Intel package temperature 49°C before the lane
comparison and 65°C after it. Ratios are medians of same-round ratios.

| Host | Load | Tokio → libuv req/s | Paired | p99 ms |
| --- | --- | --- | ---: | --- |
| Ryzen | 7.85 → 13.53 | 138,775 → 107,958 | 0.746× | 2.02 → 2.08 |
| Intel | 2.61 → 8.29 | 203,873 → 212,396 | 1.042× | 1.32 → 0.90 |

The Rust test saw different addresses on the copying version and matching
addresses after borrowing. Kept Node error creation outside the Rust-only
test because dropping a napi error needs Node symbols. Release Tokio
passed all 12 JSON dispatch tests.

### Tokio batch comparison

Same CPUs, core layout, client, flags and seven rotating pairs as above.
Intel package temperature 48°C before and 65°C afterward.

| Host | Load | Base → borrowed req/s | Paired | p99 ms |
| --- | --- | --- | ---: | --- |
| Ryzen | 11.51 → 14.29 | 136,969 → 131,289 | 1.022× | 2.10 → 2.01 |
| Intel | 0.73 → 9.50 | 201,911 → 213,574 | 1.012× | 1.32 → 1.26 |

Four of seven Ryzen pairs and five of seven Intel pairs favored borrowing.
On Ryzen the ratio of separate medians went the other way. These results
cannot establish a reliable throughput gain.

Ryzen 9 5900X, same affinity, three alternating pairs at load 13.46 → 12.70,
oha -c 100 -n 300000 after -c 100 -n 100000. All 1,800,000 timed requests
returned HTTP 201. First response body and non-Date headers matched.
perf stat main-thread user instructions/request fell from 20,837 to 20,421.
Cycles/request rose from 11,690 to 12,440. Median throughput fell from
144,512 to 134,470 req/s. Check the cost at matched traffic too.

Same Ryzen setup and counts, adding -q 85000 to warm-up and measurement,
load 12.39 → 16.41. All 1,800,000 HTTP 201. Instructions/request
20,812 → 20,569, cycles/request 15,351 → 15,583. Delivered throughput
84,929 → 83,239 req/s, p99 2.13 → 3.21 ms. The candidate delivered less
than the target in two rounds. Check with other cores and on Intel.

Intel i7-1360P API, load 8.74 → 5.83, 65 → 75°C, same Intel layout,
five alternating pairs at oha -c 100 -z 5s after 1 s warm-up.
69,257 → 69,545 req/s, paired 0.998×. Median p99 3.25 → 3.30 ms.

### Matched-rate cross-check

Five alternating pairs per machine, oha -c 100 -n 300000 after -c 100
-n 100000. The same -q cap applied to warm-up and measurement. All
six million timed responses were HTTP 201. Initial bodies and non-Date
headers matched. Values are medians.

| CPU | Server / client | Load | Cap | Base → borrowed req/s | p99 ms |
| --- | --- | --- | ---: | --- | --- |
| Intel i7-1360P | 0,2,4,6 / 8–11 | 4.93 → 4.56 | 120,000 | 119,853 → 119,912 | 1.57 → 1.55 |
| Ryzen 9 5900X | 6–9 / 12–15 | 15.76 → 17.64 | 75,000 | 74,947 → 74,927 | 2.05 → 4.29 |

Intel package temperature 61 → 77°C. Intel p99 improved in five pairs.
Ryzen p99 worsened in four. One borrowed run reached only 35,239 req/s.
The Ryzen median p99 still rose when excluding that entire pair.
The shared machine makes causal attribution uncertain.

2026-12-11 — Discard the scratch change. Fewer instructions did not give
a reliable throughput gain and both Ryzen fixed-rate trials showed worse
tail latency. No transport or runtime changes retained. The release
gates in RX-52 apply to the unchanged code. The 2× goal stays open.

### Four-worker scheduling diagnostic

Intel i7-1360P, stock 494ad45, four workers on CPUs 0,2,4,6,
client 8–11. Three alternating pairs with oha -c 100 -z 5s -w
after -c 100 -z 1s -w. Load 1.16 → 7.98, 49 → 77°C. Used taskset
on the four Node event-loop thread IDs after all four listeners were
ready. No change to the client or server code. Ordinary scheduling
delivered median 303,036 req/s and p99 8.14 ms. Individually pinning
each event loop gave 314,358 req/s and 8.13 ms but lost two of three
pairs. Keep the scheduler defaults.

### Client capacity

Intel i7-1360P, unchanged four-worker JSON POST server on 0,2,4,6.
Only the oha affinity varied. Three alternating pairs at load 7.34 →
11.35, 64 → 75°C, oha -c 100 -z 5s -w after -c 100 -z 1s -w. CPUs
8–11 delivered median 276,025 req/s at p99 8.15 ms. CPUs 8–15 delivered
421,762 req/s at 4.18 ms. All three pairs favored the wider client.
These are end-to-end effects. They do not establish a server-only speedup.
