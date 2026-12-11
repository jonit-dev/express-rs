# RX-43 — Batched reply metadata

**Status:** DONE 2026-12-11 (experiment rejected)

## Goal

Reduce the native array reads per synchronous reply and measure the result on
ordinary middleware. Preserve fresh output, failure masks and both transports.

## Acceptance

- [x] Check status, compression, ETags, byte payloads, disconnects and order.
- [x] Compare flush cost, throughput and p99 with 119f084 on realistic-stack.
- [x] Verify repository checks, release compatibility, fairness and bridge before keeping a change.

## Decisions

2026-12-11 — The RX-35 batch call still reads five typed fields per response.
Try a single word for status and flags. Keep strings and byte snapshots intact.
The RX-41 JSON callback path uses a separate operation and stays unchanged.

2026-12-11 — Reject the protocol change. Removing a field saved about 50 ns
per response in the median instrumented trial. All three uninstrumented
paired throughput ratios were within 1% of baseline. The additional coupling
between JS and Rust versions is not justified. Retain the protocol-independent
gzip, Unicode and strong ETag comparison against Express.

## Evidence

The new batch test failed with five fields on 119f084. The four-field build
passed with a 202 status, gzip, strong ETag and a Unicode payload on both
transports. The batch suite passed 4/4 on Tokio and 2/2 on libuv with two
Tokio-only skips. The release passed 63 tests covering batches, disconnects,
streaming, SSE and native WebSockets. Both compatibility reports passed
1261/1261. The out-of-process fairness test measured a 12 ms maximum timer
gap on Ryzen 9 5900X.

The Linux x64 release shrank from 5,805,784 to 5,805,400 bytes. The internal
frame format requires shipping the JS and native addon together. npm run build
regenerated the declaration comment for flushReplies. Its signature is unchanged.

[Paired measurements](../../performance-log.md#rx-43--batched-reply-metadata-2026-12-11).
The experimental build passed npm run check on the tracked snapshot (48 Rust,
439 default, 164 libuv and 276 Express passes, 10/1/169 Node skips). The Ryzen
9 5900X bridge gate passed with zero errors and -9.3% RSS drift, load 15.1,
oha -c 500 -z 30s -w, three runs.

After reverting the experimental code and its format assertion, npm run build
reproduced the baseline binary byte for byte and regenerated the original
bindings. The retained test passed on Express. Batch and compression suites
passed 9/9 on Tokio, 7 passed and two skipped on libuv. The final tracked
snapshot passed npm run check with 48 Rust, 439 default, 164 libuv and 277
Express passes (10/1/168 Node skips). Both tracked snapshots excluded three
unrelated untracked results.
