# PRD-RX-40 — Synchronous GET with native middleware

**Status:** DONE 2026-12-11
**Depends on:** RX-32, RX-37

## Goal

Reduce per-request JS allocations for synchronous JSON GET routes with native CORS
and compression. Run the original closure, matcher and serialization on every request.

## Acceptance

- [x] Prove dispatcher use, negotiated encoding, conditional reads, fallback and middleware parity.
- [x] Compare API and realistic-stack against 487a409 in rotating trials. Reject a repeatable regression.
- [x] Run compatibility, fairness, bridge and repository checks. Record the handoff floors.

## Decisions

2026-12-11 — Reuse the existing handler analysis and batch protocol. Keep arbitrary middleware on the normal path.

2026-12-11 — Reject the first implementation for unrelated paths. Both eligible and unrelated
GETs entered the batch and every miss paid to build a full request again. Filter by the
literal prefix before dispatch. The filter only selects candidates. Express owns matching,
case sensitivity and decoding. Unmatched requests retain their original routing semantics.

## Evidence

- The new CORS/compression test first counted one ordinary reply frame instead of zero.
  The unrelated-path test then caught one unnecessary resume. Both passed after their fixes.
  The release passed 11/11 cases on Tokio and 10/10 applicable cases on libuv and Express.
  Mixed requests covered 48 concurrent reads with distinct routes, gzip and identity,
  compression thresholds, closure effects and middleware boundaries.
- First build, i7-1360P, Node 24.22.1, client CPUs 8–11, free Tokio, five rotating pairs of
  oha -c 100 -z 5s vs 487a409. API 1.420× (load 5.25), realistic-stack 0.998× (4.38),
  plain GET 1.440× (9.78), late GET in 1,000 routes 0.848× (8.75). The plain GET
  saturated p99 increased 1.68 → 7.25 ms. The late-route regression motivated the prefix check.

- Prefix check, same Intel setup. Late GET recovered to 0.996× (load 9.26), p99 1.73 →
  1.72 ms. Matched traffic p99 at -q 91000 fell 1.51 → 1.22 ms on plain GET (load 7.71),
  at -q 37000 it fell 1.79 → 1.29 ms on the API (load 6.54). These measure latency
  below saturation. They do not establish that tail latency at saturation improved.
- The initial [stock run](../../../bench/results/20261211-221104-workloads-487a409.json)
  used the Ryzen 9 5900X, load 22.3, three interleaved runs of oha -c 100 -z 8s -w.
  API 3.54× Fulmine, hello-pure 4.52× and routes-pure 6.76× cleared the historical
  floors. Static-br 18.91× and static-gzip 14.68× missed them. See the
  [performance log](../../performance-log.md#2026-12-11--rx-40-synchronous-get-dispatch).
- Final release compatibility passed 1261/1261 on each lane. Fairness maxGap was 14 ms.
  The tracked snapshot passed npm run check with 47 Rust, 436 default, 164 libuv
  and 274 Express passes. Node skips were 10, 1 and 168. The snapshot keeps three
  unrelated untracked benchmark files out of the check.
- Bridge, oha -c 500 -z 30s -w, three runs. Ryzen 9 5900X load 15.8 passed at
  6.46× Express, zero errors and -0.2% RSS drift. On i7-1360P load 8.3, zero errors
  and -0.1% drift passed, throughput missed at 2.56×. Three rotating pairs on Intel
  at -z 12s gave 0.995× of the previous bridge, which also fell short of 3× using
  the measured Express rate. This PRD leaves that host-specific gap open.
- Final Ryzen 9 5900X, three rotating rounds of oha -c 100 -z 6s, client 16–23.
  API reached 2.96× Fulmine and 1.368× paired vs 487a409 (load 13.70).
  Static-br reached 24.23× Fulmine (load 19.83), gzip 15.22× (21.86).
  The 16× gzip floor remains open. Paired changes were 1.133× and 1.055× respectively.
- Final [Intel JSON run](../../../bench/results/20261211-221905-workloads-487a409.json)
  on i7-1360P, load 11.9, three interleaved oha -c 100 -z 8s -w runs gave
  1.69× and 1.64× Fulmine on one and four cores. Both were below 5× Express.
  At -q 128197, -c 100 -z 8s, load 6.22, three pinned pairs, one-core p99
  moved 0.87 → 0.88 ms. The overall 2× target remains open.
