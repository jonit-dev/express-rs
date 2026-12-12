# PRD-RX-41 — JSON reply ownership

**Status:** DONE 2026-12-11
**Depends on:** RX-40

## Goal

Remove duplicate body copies and per-reply header parsing from Tokio JSON batches.
Keep the original Express callback, request parsing, ETags, compression and CORS.

## Acceptance

- [x] Prove the batch sends only its owner and response frames. Check byte counts,
  statuses and fresh bodies against Express, including Unicode.
- [x] Compare 853872f and candidate builds on JSON, API and mixed middleware. Reject a repeatable regression.
- [x] Run release compatibility, fairness, bridge, and repository checks for any runtime change kept.

## Decisions

2026-12-11 — Reuse the native JSON response builder for both transports. The registered
native middleware determines the response fields. Keep the route analysis unchanged.

2026-12-11 — Keep the shared response builder for the verified copy removal.
Throughput and RSS were effectively unchanged in the paired tests. Saturated
one-core p99 rose on Intel. The difference disappeared at matched traffic.
The mixed middleware path still uses the general Express response code.

## Evidence

[Paired trials and server comparisons](../../performance-log.md#rx-41--json-reply-ownership-2026-12-11).
The Unicode test failed on the old four-argument batch interface. With the change,
JSON dispatch passed 12 tests on Tokio and 11 on each of libuv and Express
(one Tokio-only skip each). The Rust pointer test confirms that the response
owns the original body bytes. Both release compatibility reports passed 1261/1261.
Out-of-process fairness passed with a maximum timer gap of 12 ms on Ryzen 9 5900X.
Dashboard tests passed 8/8 and the build passed. Chromium showed the new
four-worker JSON result in the detailed comparison.

The first Intel check pinned to CPUs 1–6 exceeded the Brotli latency limit.
I interrupted accept-emfile after 59 s with 167 connects pending behind a full
backlog. A 14 s baseline probe also timed out. Both cutoffs were too short.
The unpinned test passed in 72 s on Intel and 71 s on Ryzen. The separate
Intel Brotli test also passed in isolation.

Both machines passed npm run check in tracked snapshots with 48 Rust, 437
default, 164 libuv and 275 Express passes (10/1/168 Node skips). Three unrelated
untracked result files were excluded.

Ryzen 9 5900X bridge, oha -c 500 -z 30s -w, three runs per server. First
run failed the symmetric drift check at -10.1%. The unchanged repeat passed
at -2.5% drift and 6.55× Express. Both runs had zero errors.
