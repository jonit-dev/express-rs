# RX-46 — JSON middleware on requests without body framing

**Status:** DONE 2026-12-11

## Goal

Avoid creating a header proxy and socket solely to decline parsing a request
without body framing. Keep middleware order and body-parser fallback behavior.

## Acceptance

- [x] Check an empty request, earlier middleware edits, previously supplied bodies and zero-length JSON against Express.
- [x] Verify header and socket laziness, both transports, compatibility, fairness and the bridge gate.
- [x] Compare throughput and latency against ef4399f on bodyless and mixed requests.

## Decisions

2026-12-11 — Leave the Express router in control of matching and invocation.
Use the existing header-name bloom only as a negative proof of body framing.

2026-12-11 — Treat a possible match, an edited header map, an application
override or an already touched socket conservatively. Leave explicit zero
length to the parser. When middleware removes framing on a buffered request,
check the JS view before consuming the wire payload.

## Evidence

The empty GET test originally observed eager allocations on both transports.
Removing both framing headers still returned parsed JSON on libuv, while
Express declined it. The application getter test caught the first shortcut
ignoring injected framing. All three now pass. The focused body, lazy access,
middleware and JSON dispatch tests passed 29 with one skip on each transport,
23 with seven skips on Express. Compatibility passed 1,261/1,261 on both
transports. The loop fairness test passed.

The tracked snapshot passed npm run check with 48 Rust, 444 default, 164
libuv and 282 Express passes (10/1/168 Node skips). It excluded three
unrelated untracked result files. The bridge gate passed on Ryzen 9 5900X
at load 18.3 with oha -c 500 -z 30s -w, three runs, 5.42× Express, zero
errors and −1.3% RSS drift.

[Two-host results](../../performance-log.md#rx-46--json-middleware-without-body-framing-2026-12-11).
Keep the change for the framing fix and verified lazy access. Intel single
process throughput improved slightly. Four workers were flat and the Ryzen
GET result changed direction on repeat. No general speedup or RSS claim.
The 2× Fulmine throughput minimum remains open.
