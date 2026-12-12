# PRD-RX-38 — Listener memory and middleware parity

**Status:** DONE 2026-12-11
**Priority:** P1 — dynamic apps pay for unused static-file state.
**Complexity:** 1 → LOW. Risk override none.
**Owner:** Agent
**Depends on:** RX-37

## Context

Every listener serializes a complete MIME table into Rust. Only the native file server reads it.
The stock realistic-stack GET exercises middleware but carries no body.

## Solution

Register the table once when the first native static layer registers. Compare the two builds
with identical workloads and verify POST middleware behavior against real Express.

## Non-Goals

Keep the benchmark, user middleware, V8 heap settings and HTTP semantics unchanged.

## Acceptance Criteria

- [x] AC-1 [local, agent] No MIME transfer for API-only listeners and one for multiple static mounts. Proof via `node --test test/native/static.test.mjs` on both lanes.
- [x] AC-2 [local, agent] Real middleware and asynchronous application work preserve logging, validation, headers and response bodies. Proof via `node --test test/integration/middleware-stack.test.mjs` on both lanes and Express.
- [x] AC-3 [local, agent] Lower incremental RSS across 32 live API listeners with a paired realistic-stack throughput check. Proof via fresh Node processes with GC before both RSS samples and `bench/ab.sh realistic-stack`.
- [x] AC-4 [local, agent] Runtime gates pass. Proof via `npm run check`, `node scripts/compat-report.mjs`, `bash bench/gate.sh` and `node --test test/gc/loop-fairness.test.mjs`.

## Integration Ledger

app.listen invokes registerNative in lib/native.js, which registers static mounts on RustServer or UvServer.

## Decisions

- 2026-12-11 (agent) Track first-listener setup separately from sustained request throughput and include a mixed middleware case with a real asynchronous file read.

## Execution Phases

1. Verify transfer count and static content types.
2. Compare application behavior, memory and workload results.

## Verification on 2026-12-11

- The stock [realistic-stack run](../../../bench/results/20261211-213435-workloads-f04ce05.json) on f04ce05, Ryzen 9 5900X, load 29.9, Node 24.22.1, oha -c 100 -z 8s -w, median of three interleaved runs, gave 17,819 req/s vs Express 8,589, Fulmine 16,258 and Go 45,144. P99 was 14.2 / 17.2 / 21.1 / 20.4 ms respectively, RSS 178 / 107 / 96 / 26 MiB. This is a GET with Helmet, CORS, cookie parsing, a JSON middleware layer, Morgan writing to a sink and a 40-item response. It exercises neither a database nor request JSON parsing.
- i7-1360P, free Tokio, client 8–11, oha -c 100 -z 5s. Five pairs vs 60a6189 gave 1.002× (load 6.10, p99 4.33 → 4.18 ms). Seven pairs with the MIME transfer moved to the first static layer gave 0.997× vs f04ce05 (load 4.45). In the final implementation the existing static mount count triggers the transfer once after registration. Five pairs at -z 6s, load 3.69 gave 1.013× vs f04ce05, p99 4.36 → 4.29 ms. Treat the changes as noise.
- Ryzen 9 5900X, load 26.16–26.70, Node 24.22.1 with --expose-gc. In five pairs of fresh processes, collect GC and sample process RSS after loading the module, listen on 32 ephemeral loopback ports with independent JSON apps, collect GC again and subtract the first reading. Median incremental RSS fell 10.41 → 3.38 MiB. Median time to listen fell 30.45 → 17.08 ms. This measures listener setup. It cannot establish a per-worker saving of 7 MiB or a long-term RSS slope.
- The new test failed on the API-only listener before the change (one MIME call). Both lanes now pass all ten targeted static and middleware cases. The integration test varies cookies, malformed JSON, the size limit, async errors and request context across file reads. Morgan must log every response once. It also passed against Express. A separate 60-request probe per server matched Express response bodies, ETags, CSP and log statuses.
- The release passed 1261/1261 on both compatibility lanes. Fairness maxGap was 22 ms. The bridge passed all three checks at 7.73× Express, zero errors and -0.5% RSS drift (Ryzen 9 5900X, load 22.5, oha -c 500 -z 30s -w, three runs). The dirty flag on the bridge record reflects this uncommitted listener change.
