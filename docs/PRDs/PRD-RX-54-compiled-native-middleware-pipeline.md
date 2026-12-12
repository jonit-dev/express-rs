# PRD-RX-54 — Compiled native middleware pipeline

**Status:** IN PROGRESS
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
**Status:** DONE 2026-12-11

- [x] Establish the cost of routing, header work, cookies, logging, serialization and transport with the real stack. Profile the unchanged baseline and one end-to-end prefix prototype. Prove identical first and subsequent responses, one log per request and advancing counters before timing. Use the paired protocol below.

Estimate how much CPU time must disappear to reach each target at fixed
capacity. Distinguish main-thread CPU from elapsed time and client limits.
If the prefix cannot materially improve throughput, stop expanding it,
record the limiting component and leave the performance criteria open.
A profile with middleware removed cannot qualify.

#### Phase 2 — Preserve observable behavior
**Status:** DONE 2026-12-11

- [x] The unchanged realistic-stack executes the planned prefix once on both lanes. A test-only counter proves fewer JS layer calls, one handler invocation, and no header FFI on a route that reads none. Prove with the new integration suite below.
- [x] Differential tests match Express for Helmet before and after CORS, OPTIONS, duplicate policies, dynamic origins, overwritten headers, malformed JSON, conditional GET and error responses. Compare status, body, header multiplicity, log output and order.
- [x] The same suite covers late stack and prototype changes, URL rewrites, mounted routers, next('route'), rejected promises, AsyncLocalStorage and disconnects. Assert exactly-once side effects and fallback before any unsafe shortcut.

Add `test/integration/middleware-pipeline.test.mjs`. Run it via
`node --test test/integration/middleware-pipeline.test.mjs` with
`LANE=tokio`, `LANE=uv` and `TARGET=express`. Use the real npm factories
on the oracle. Include an unrecognized wrapper and a changed registration
after listen. Start with failing assertions for the missing optimization.

#### Phase 3 — Qualify the release
**Status:** IN PROGRESS

- [x] Both release transports pass the compatibility and stability gates below. Keep a red gate open and investigate the failing workload before proceeding.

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


2026-12-11 — Compile the two adjacent, root-mounted Helmet and fixed
CORS layers in either order. Identify library factories by identity in a
WeakMap. Keep request-dependent OPTIONS in the original chain for mixed
prefixes. A preflight answered before dispatch cannot account for a late
layer replacement, listener or tracing subscriber. Unmixed native CORS
keeps the native preflight path. The same JS guard runs on both lanes.
Use the existing Rust PreparedHeaders path for the union of static
fields. Keep the live remaining stack via an offset view so additions
during an asynchronous next() stay visible. Keep stacks of 100 or more
layers on the original router to preserve its event-loop yield point.

## Evidence

### Available gain

Node 24.22.1, Rust 1.96.0, release 494ad45. The code under lib/ and src/
and both workload scripts were unchanged at 05d3615. No edits to the
workload. Before profiling, the first three requests to the equivalent
recording-stream fixture matched Express for both lanes, including
fresh JSON counters 1, 2, 3, status, repeated headers, validators and
three combined lines. Excluded Date, connection framing and log time.
For 204, hyper omits the single Content-Length of zero sent by Node,
as in the existing CORS suite. This is a known wire difference.

Ryzen 9 5900X, unpinned single process, real realistic-stack,
oha -c 100 -n 180000 after -c 100 -n 30000, cookie:sid=abc and
origin:https://app.example. V8 inspector sampling interval 150 µs,
started after warmup. All four samples had 180,000 HTTP 200 responses
and no errors. Main-thread CPU is process.threadCpuUsage user plus
system time divided by completed requests. Excludes Tokio helpers.
Wall rate includes profiling overhead and is not a release result.

| Variant | Load / °C | Active samples | Routing | Response headers | Cookies | Logging | JSON helper | Bridge JS | Main µs/req | Wall req/s |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Base Tokio | 7.94 / 80 | 31,540 | 7.91% | 5.63% | 1.65% | 12.53% | 27.53% | 11.03% | 34.84 | 25,134 |
| Prefix Tokio | 22.64 / 80 | 35,254 | 9.42% | 1.74% | 1.55% | 13.87% | 28.36% | 10.88% | 39.82 | 21,942 |
| Base libuv | 7.33 / 80 | 44,746 | 9.58% | 8.47% | 2.24% | 11.82% | 23.46% | 10.05% | 72.63 | 11,827 |
| Prefix libuv | 21.74 / 82 | 43,166 | 11.82% | 1.86% | 2.92% | 12.60% | 25.79% | 9.61% | 72.74 | 11,888 |

Non-idle leaf shares, not inclusive stacks. Logging includes on-headers,
on-finished, ee-first and basic-auth. Bridge JS includes the request,
dispatch, context, panic guard and batch modules. Anonymous frames and
native work are not redistributed. The two wrapper bodies themselves
accounted for 0.36% Tokio and 0.64% libuv before fusion. Even eliminating
all routing and response-header self time would save only about 14–18%
of sampled active time. At fixed capacity RX-52's ratios require removing
52.5% ordinary or 67.5% worker service cost to double Fulmine. Reaching
Go parity at those ratios needs 48% and 31%. These are budget estimates,
not server ceilings. The client, scheduling and temperature affect both
ratios. Logging is the first RX-55 candidate. Keep cookie work separate.

### Initial prototype

Intel i7-1360P, same Node and release binary. Seven alternating pairs
per cell via bench/ab.sh realistic-stack, oha -c 100 -z 5s after
-c 100 -z 1s. Client 8–15, one server process unrestricted or CPU 0.
Load 0.18 → 2.59 → 1.70, 47 → 71 → 73°C. This first prototype
precedes the late-change fixes below. No release claim from these rows.

| Lane and affinity | Base → prefix req/s | Paired ratio | Base → prefix p99 ms |
|---|---:|---:|---:|
| Tokio free | 45,409 → 48,279 | 1.052× | 4.89 → 4.38 |
| Tokio pinned | 33,219 → 34,998 | 1.059× | 6.04 → 5.47 |
| libuv free | 35,825 → 37,169 | 1.048× | 4.23 → 2.90 |
| libuv pinned | 34,191 → 36,718 | 1.077× | 5.55 → 4.07 |

Ryzen 9 5900X, same protocol, client 16–23, server unrestricted or
CPU 0. Load 24.29 → 31.69 → 27.60, with 40.73 after free libuv.
Temperature 87 → 81 → 83°C. Identical-build A/A at load 10.90 with
oha -c 100 -z 4s after -z 1s gave 1.067× and 1.669×. The shared
desktop cannot resolve small changes in throughput under this load.
These samples do not establish a win.

| Lane and affinity | Base → prefix req/s | Paired ratio | Base → prefix p99 ms |
|---|---:|---:|---:|
| Tokio free | 17,503 → 20,219 | 1.076× | 11.78 → 10.32 |
| Tokio pinned | 12,623 → 12,601 | 1.000× | 25.98 → 25.24 |
| libuv free | 6,103 → 7,282 | 1.137× | 41.12 → 34.30 |
| libuv pinned | 8,311 → 9,703 | 1.098× | 24.66 → 25.26 |

### Correctness

The original build failed the two optimization assertions on both lanes.
Review reproduced invalidation failures with a self-removing diagnostic
subscriber, prototype accessors, settings getters that install a denying
handler, a replaced preflight handler, invalid CORS configuration and a
long synchronous chain. Added regression cases before the fixes. The
native jsDispatchCount measures crossings. The JS counters also measure
actual executions of the original factory functions, including a control
where a route is added mid-request and the following request deoptimizes.


On Node 24.22.1 the release pipeline suite plus the CORS and Helmet
suites passed 45 on Tokio, 45 on libuv and 35 on Express with 10
native-only skips. Added a wrapping function carrying the CORS symbol
properties. Before the fix the native preflight skipped that wrapper.
Only a genuine factory registered by identity is now eligible.

### Phase 2 gate

The final suite passed 28/28 on both native lanes on Intel i7-1360P.
On Ryzen 9 5900X, taskset -c 0-7 npm run check passed 48 Rust, 476
default, 164 libuv and 312 Express (10/1/170 skips). Rebuilt release
with npm run build. Both lanes passed node scripts/compat-report.mjs
1,261/1,261 in a non-hidden release snapshot. In .worktrees both runs
stopped at 802/808 in res.download because the fixture path contains a
dot directory. No vendored changes. Loop fairness passed with maximum
gaps of 11 ms Tokio and 15 ms libuv. The separate bridge gate passed
AC-4/5/6 on Ryzen 9 5900X, load 24.15 → 34.79, 83 → 79°C, three
oha -c 500 -z 30s -w rounds, 69,623 vs 15,788 req/s (4.41× Express),
zero errors, RSS drift −2.1%.

Intel i7-1360P, Node 24.22.1, same protocol as the initial seven pairs.
After adding the accessor and observer guards, before switching the
test counter to jsDispatchCount and checking wrapper identity for
CORS-first preflights, load 0.48 → 2.46 → 1.83, 63 → 94 → 73°C.

| Lane and affinity | Base → guarded req/s | Paired ratio | Base → guarded p99 ms |
|---|---:|---:|---:|
| Tokio free | 44,915 → 45,199 | 1.040× | 4.64 → 4.62 |
| Tokio pinned | 32,624 → 34,031 | 1.037× | 5.71 → 5.74 |
| libuv free | 35,156 → 36,836 | 1.054× | 4.13 → 5.02 |
| libuv pinned | 34,236 → 36,163 | 1.067× | 5.84 → 5.38 |

Intel i7-1360P final JS against 494ad45, unrestricted Tokio server,
client 8–15, three rotating pairs via bench/ab.sh, oha -c 100 -z 5s
after -z 1s. Load 0.55 → 16.13, 58 → 78°C. Paired ratios JSON POST
1.001×, API 1.016×, hello-pure 0.996×, routes-pure 0.998× and static
Brotli 1.017×. The harness only requests Brotli for static.

### Release qualification

Three additional Express comparisons failed before the follow-up fix.
A removeHeader getter could replace the second layer with a denial
after validation. Check for overrides before reading methods and check
layer identity last. Preserve header enumeration for CORS first and
defer at 100 layers so an appended route still yields. Both lanes
passed 31 cases each. Express passed 30 with the native counter case
skipped. Node 24.22.1, Rust 1.96.0, npm run check passed 48 Rust,
479 default, 164 libuv and 315 Express. Rebuilt the release and copied
it to the non-hidden compatibility fixture. Tokio and libuv passed
1,261/1,261 each with no skips. Fairness max gaps were 26 and 14 ms.

The bridge gate passed AC-4/5/6 on Ryzen 9 5900X at load 39.5,
three oha -c 500 -z 30s -w rounds, 59,150 vs 16,932 req/s
(3.49× Express), zero errors and −0.2% RSS drift.

### Unchanged application comparison

Release aa711ea, before the three follow-up fixes, Node 24.22.1,
automatic lane, median of three interleaved oha -c 100 -z 8s -w runs
after -c 50 -z 2s per target. Ordinary processes unrestricted.
Workers use four server cores, Fulmine cluster=4 and Go GOMAXPROCS=4.
Columns show raw req/s, then express-rs ratios. GiB compares req/s
per GiB against Fulmine using summed process RSS.

| Host | Mode | express-rs | Fulmine | Go | vs Fulmine | vs Go | GiB |
|---|---|---:|---:|---:|---:|---:|---:|
| Ryzen 9 5900X | ordinary | 5,892 | 10,635 | 44,858 | 0.55× | 0.13× | — |
| Ryzen 9 5900X | workers | 43,401 | 71,895 | 76,447 | 0.60× | 0.57× | 1.03× |

[Ryzen run](../../bench/results/20261212-020234-workloads-aa711ea.json)
on server 0–3, client 4–7 for workers. Load 19.23 → 36.96, up to
62.54 observed, 86 → 79°C. Session interrupted during JSON POST after
86 of 114 samples. Resumed only the missing measurements against the
same snapshot. Both stack rows finished before interruption. Zero
errors across all rows. Verified rendered ordinary and equal-core
throughput and both peer ratios against the JSON in Chromium. Heavy
contention makes this unsuitable for server ceiling estimates.
