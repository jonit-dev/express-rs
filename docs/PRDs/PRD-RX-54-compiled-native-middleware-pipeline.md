# PRD-RX-54 — Compiled native middleware pipeline

**Status:** NOT STARTED
**Priority:** P1 — close the mixed middleware throughput gap without changing application code
**Complexity:** 6 → HIGH. Risk override for Express dispatch order, security headers and error handling.
**Owner:** Agent
**Depends on:** RX-27, RX-49
**Parent:** [Beat Go on JS routes](EPIC-beat-go-js-routes.md)

## Context

Start with [RX-52](done/PRD-RX-52-json-stack-comparison.md) and its
[recorded run](../../bench/results/20261212-005218-workloads-ec95450.json).
On Intel i7-1360P at load 11.6, Node 24.22.1, three interleaved
`oha -c 100 -z 8s -w` runs, realistic-stack reached 0.95× Fulmine and
0.52× Go. Four workers on CPUs 0,2,4,6 with client 8–11 reached 0.65×
Fulmine and 0.69× Go. The package reached 100°C. Remeasure before
projecting gains. At those ratios, reaching 2× Fulmine requires about
2.1× and 3.1× the current throughput respectively.

The actual [workload](../../bench/workloads-app.mjs) registers Helmet,
CORS, cookie-parser, express.json(), Morgan and a GET handler that reads
params and cookies and increments a captured counter. Helmet already
prepares constant fields. The leading native scan stops at an unmarked
layer. The JSON shortcut cannot run this stack. RX-25 cannot lower
the captured handler. Compiling its arithmetic with RX-26 would miss
the problem.

## Solution

At listen time, identify a safe prefix of root-mounted, library-owned
middleware and the exact Express layer where ordinary processing resumes.
Start with static Helmet policies and fixed CORS. Apply their effects in
order, once, sharing the existing prepared headers and preflight logic.
Use one ordinary dispatch for the remaining JS chain. Keep the original
request, response, router semantics and handler closure. Count actual
crossings and eliminated layer calls. Existing batching already avoids
a separate Rust wake for each middleware.

```mermaid
flowchart TD
  A[Request] --> B{Plan valid before effects?}
  B -->|No| C[Original Express dispatch]
  B -->|Yes| D[Ordered native prefix]
  D -->|Terminal preflight| E[Return with preceding headers]
  D -->|Continue| F[Resume at first unexecuted layer]
  F --> G[Original npm middleware and JS handler]
  G --> H[Existing reply and finish path]
```

## Integration ledger

| Boundary | Change and invariant |
|---|---|
| `lib/native.js` and `lib/express.js` | Reuse registration metadata. Guard layer identity, order, mount, settings, patched methods, listeners and instrumentation. A replaced or unprovable chain takes the original path before effects. |
| `src/server.rs` and `src/uv/` | Share planning semantics across transports. Preserve earlier headers even on OPTIONS. Keep dependent effects on JS when they cannot be checked before a native response. |
| `lib/response.js`, `lib/batch.js` and `src/replies.rs` | Make values visible to later middleware including get, remove, overwrite and Vary merging. Preserve listener order, validators and aborts. |
| Express continuation | Preserve req.url, baseUrl, originalUrl, params, next, error handlers and async context. After any effect resume at the next eligible layer. Do not restart the stack or mutate a shared router per request. |

## Non-goals

Keep npm cookie-parser and Morgan unchanged, including their callbacks.
Do not infer middleware identity from function names or source strings.
No new public API, package interception, JIT, cached payloads or benchmark
edits. Leave JSON parsing and optional validation under their existing
contracts. [RX-55](PRD-RX-55-native-cookies-access-logging.md) covers
explicit adapters separately.

## Execution phases

#### Phase 1 — Measure the available gain
**Status:** NOT STARTED

- [ ] Establish the cost of routing, header work, cookies, logging, serialization and transport with the real stack. Profile the unchanged baseline and one end-to-end prefix prototype. Prove identical first and subsequent responses, one log per request and advancing counters before timing. Use the paired protocol below.

Estimate how much CPU time must disappear to reach each target at fixed
capacity. Distinguish main-thread CPU from elapsed time and client limits.
If the prefix cannot materially improve throughput, stop expanding it,
record the limiting component and leave the performance criteria open.
A profile with middleware removed cannot qualify.

#### Phase 2 — Preserve observable behavior
**Status:** NOT STARTED

- [ ] The unchanged realistic-stack executes the planned prefix once on both lanes. A test-only counter proves fewer JS layer calls, one handler invocation, and no header FFI on a route that reads none. Prove with the new integration suite below.
- [ ] Differential tests match Express for Helmet before and after CORS, OPTIONS, duplicate policies, dynamic origins, overwritten headers, malformed JSON, conditional GET and error responses. Compare status, body, header multiplicity, log output and order.
- [ ] The same suite covers late stack and prototype changes, URL rewrites, mounted routers, next('route'), rejected promises, AsyncLocalStorage and disconnects. Assert exactly-once side effects and fallback before any unsafe shortcut.

Add `test/integration/middleware-pipeline.test.mjs`. Run it via
`node --test test/integration/middleware-pipeline.test.mjs` with
`LANE=tokio`, `LANE=uv` and `TARGET=express`. Use the real npm factories
on the oracle. Include an unrecognized wrapper and a changed registration
after listen. Start with failing assertions for the missing optimization.

#### Phase 3 — Qualify the release
**Status:** NOT STARTED

- [ ] Both release transports pass the compatibility and stability gates below. Keep a red gate open and investigate the failing workload before proceeding.

## Acceptance criteria

- [ ] Ordinary realistic-stack reaches ≥2× Fulmine raw req/s with zero errors in the recorded comparison. Report Go throughput and the remaining gap.
- [ ] Four-worker realistic-stack reaches ≥2× Fulmine cluster raw req/s on the same four cores with zero errors and at least parity in req/s per GiB. Report Go separately.
- [ ] Paired checks show no repeatable throughput regression above 3% on JSON POST, API, hello-pure, routes-pure and both static encodings. Check matched-load p99 and RSS alongside saturation. Verify the recorded ordinary and worker values in the dashboard.

## Measurement and release gates

1. Build release snapshots with Node 24 and Rust 1.96. On each host run
   `ROUNDS=7 DUR=5 bash bench/ab.sh realistic-stack base=$BASE@tokio candidate=$CANDIDATE@tokio`
   and repeat with both labels on libuv. Use unchanged application inputs.
   Test the worker layout separately through the workload runner.
2. Run `RUNS=3 DUR=8 RECORD=1 bash bench/workloads.sh realistic-stack json-post api hello-pure routes-pure static-br`
   on Ryzen 9 5900X and Intel i7-1360P. Keep default affinity for the
   headline. Repeat pinned rows with more disjoint client cores where
   available for **all** targets. Label diagnostics separately. If the
   client limits throughput, withhold server ceiling claims.
3. Record CPU, load, temperature, server/client affinity, Node, revisions,
   lanes, workers and oha flags. Compare p99 at the same offered rate
   near 60% of the slower server's capacity. Keep fresh payloads, all
   security headers, cookies, ETags and logging active. Report every miss.
4. Run `npm run check`, then rebuild release with `npm run build`.
   Run `node scripts/compat-report.mjs` on each lane (1261/1261),
   `node --test test/gc/loop-fairness.test.mjs` on each lane (max gap
   below 500 ms), and `bash bench/gate.sh` (AC-4/5/6). Keep evidence here
   or in the PR. Do not edit vendored tests or generated bindings.

## Decisions

2026-12-11 — Keep drop-in and opt-in results separate. Go parity is the
comparison target. Report the measured distance even after clearing
the Fulmine gate. Do not count an opt-in result toward either drop-in row.
