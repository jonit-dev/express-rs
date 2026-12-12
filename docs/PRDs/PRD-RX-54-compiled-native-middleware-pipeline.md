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
contracts. [RX-55](done/PRD-RX-55-native-cookies-access-logging.md) covers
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

#### Phase 4 — Reduce serialization and dispatch costs
**Status:** IN PROGRESS

- [x] Profile the current release including stringify and the reply boundary.
- [ ] Test reply encoding and dispatch independently against the phase 3 release on both hosts. Keep the existing workload, behavior and targets.
- [ ] Repeat release qualification on retained changes and refresh the dashboard records.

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

2026-12-12 — Owner decision: the opt-in `express.snapshot()` rows
(`stack-snapshot`, `equal-core-stack-snapshot`) are the 2× Fulmine
target. They pass on both hosts with a lower p99 and RSS at parity or
better (RX-55 evidence). The stock and mutable rows stay visible on the
dashboard and in each record. They are capped near 1.6× by V8's
`JSON.stringify`, and they do not count as the target.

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

2026-12-11 — João authorized expanding RX-54 to serialization and
dispatch before RX-55. Keep the prefix scope fixed. Compare the four
worker and ordinary stack first, then worker, one-core and four-core
JSON POST. Preserve real application work and middleware behavior.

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
| Intel i7-1360P | ordinary | 48,672 | 49,588 | 87,351 | 0.98× | 0.56× | — |
| Intel i7-1360P | workers | 96,670 | 136,582 | 129,554 | 0.71× | 0.75× | 1.11× |

[Ryzen run](../../bench/results/20261212-020234-workloads-aa711ea.json)
on server 0–3, client 4–7 for workers. Load 19.23 → 36.96, up to
62.54 observed, 86 → 79°C. Session interrupted during JSON POST after
86 of 114 samples. Resumed only the missing measurements against the
same snapshot. Both stack rows finished before interruption. Zero
errors across all rows. Verified rendered ordinary and equal-core
throughput and both peer ratios against the JSON in Chromium. Heavy
contention makes this unsuitable for server ceiling estimates.

[Intel run](../../bench/results/20261212-021343-workloads-aa711ea.json)
on server 0,2,4,6 and client 8–11 for workers. Load 3.28 → 8.94,
77 → 71°C with 99°C observed in flight. Zero errors across all rows.
Repeated the Chromium checks on this run. Worker efficiency clears
parity on both hosts. All four raw throughput targets miss. Intel
needs 2.04× ordinary and 2.83× worker throughput from here to reach
the Fulmine goal. Go leads by 38,679 ordinary and 32,884 worker req/s.
Even eliminating the entire measured prefix cost cannot close those
gaps. Stop expanding the prefix per phase 1. Keep RX-54 open.

### Matched offered load

494ad45 vs 30840d2, same Node, automatic lane and affinity as above.
Three rotating rounds, oha -c 50 -z 2s then -c 100 -z 8s -w -q RATE
--latency-correction. RATE is 60% of the slowest stack median among
express-rs, Fulmine and Go. Each cell is median **achieved req/s /
corrected p99 ms / RSS MiB / CPU µs per 200**. CPU uses server process
group clock ticks over the timed window. No errors. Ryzen 9 5900X
sampled load 29.69–52.21 and 76–87°C. Intel i7-1360P load 3.70–7.43
and 71–82°C.

| CPU and mode | RATE | Base | Candidate | Fulmine | Go |
|---|---:|---|---|---|---|
| Ryzen ordinary | 3535 | 3534 / 3.576 / 108.1 / 134.03 | 3534 / 34.258 / 108.6 / 120.24 | 3534 / 3.464 / 86.5 / 78.86 | 3534 / 2.035 / 20.7 / 131.2 |
| Ryzen workers | 26040 | 21845 / 1264.689 / 225.2 / 116.13 | 26014 / 62.078 / 223.7 / 97.08 | 25492 / 358.861 / 413.3 / 63.35 | 26032 / 6.414 / 16.5 / 53.34 |
| Intel ordinary | 29203 | 29192 / 5.511 / 111.9 / 52.4 | 29192 / 3.653 / 110.3 / 50.82 | 29189 / 7.641 / 97.1 / 23.12 | 29194 / 1.65 / 21.4 / 136.76 |
| Intel workers | 58001 | 57990 / 1.884 / 235.5 / 39.27 | 57985 / 1.898 / 233.8 / 36.02 | 57983 / 0.862 / 401.5 / 22.59 | 57991 / 1.063 / 18.3 / 23.15 |

Intel CPU/request fell 3.0% ordinary and 8.3% with workers. Worker p99
was essentially flat against base and over twice Fulmine's. Ryzen
ordinary p99 worsened. Ryzen worker base and Fulmine missed the offered
rate, so those corrected tail latencies include queueing under overload.

### Wider client affinity

Diagnostic only, 30840d2, unchanged workload runner and targets, Node
24.22.1, automatic lane. Three interleaved oha -c 100 -z 8s -w runs
after -c 50 -z 2s. Same pinned servers, client 4–11 on Ryzen 9 5900X
and 8–15 on Intel i7-1360P. Ryzen load 51.71 → 42.9, adjacent samples
around 80–83°C. Intel load 4.93 → 9.12 and 74 → 83°C with 100°C
observed. Raw req/s below. Ordinary rows remain unpinned.

| Host | Workload | Express | express-rs | Fulmine | Go |
|---|---|---:|---:|---:|---:|
| Ryzen | realistic-stack | 5816 | 12771 | 11335 | 46038 |
| Ryzen | equal-core realistic-stack | - | 29859 | 45420 | 60557 |
| Ryzen | json-post@1c | 9982 | 34239 | 21711 | 24722 |
| Ryzen | json-post@4c | 8488 | 81704 | 20610 | 79421 |
| Ryzen | equal-core json-post | - | 175042 | 85056 | 73705 |
| Intel | realistic-stack | 29231 | 48304 | 52398 | 86090 |
| Intel | equal-core realistic-stack | - | 90625 | 126883 | 120102 |
| Intel | json-post@1c | 44450 | 212076 | 116606 | 86599 |
| Intel | json-post@4c | 42749 | 196668 | 115463 | 198361 |
| Intel | equal-core json-post | - | 416839 | 299057 | 197464 |

Worker stack reached 0.66× Fulmine on Ryzen and 0.71× on Intel.
More client cores did not close the gap. Both ordinary comparisons
also miss. JSON POST misses the Fulmine target at 1c on both hosts
and at 4c and with workers on Intel. No server ceiling claim.

### Regression checks

Node 24.22.1, automatic lane. Server 0–3 on Ryzen 9 5900X or 0,2,4,6
on Intel i7-1360P, same wider clients. Three alternating pairs per
workload, 494ad45 and 30840d2. Warm oha -c 50 -z 1s, then -c 100
-z 5s -w at saturation and with -q RATE --latency-correction near
60% of the slower median. Ratios are medians of paired saturation
ratios. Arrows show base → candidate. RSS in MiB and p99 in ms.

| Host | Workload | Ratio | Saturated p99 | Saturated RSS | RATE | Achieved req/s | Matched p99 | Matched RSS |
|---|---|---:|---|---|---:|---|---|---|
| Ryzen | json-post | 1.2873× | 49.602 → 12.047 | 85.8 → 86.9 | 8220 | 8215 → 8216 | 24.155 → 16.051 | 83.3 → 86.7 |
| Ryzen | api | 1.1591× | 15.047 → 16.095 | 86.2 → 86.5 | 10648 | 10015 → 10271 | 269.061 → 181.942 | 85.2 → 88.5 |
| Ryzen | hello-pure | 1.1834× | 7.235 → 4.006 | 76.8 → 78.0 | 49791 | 49759 → 49768 | 59.719 → 31.915 | 76.1 → 78.2 |
| Ryzen | routes-pure | 0.9951× | 2.884 → 2.695 | 84.6 → 86.4 | 90861 | 86434 → 88934 | 227.199 → 65.104 | 85.0 → 87.0 |
| Ryzen | static-br | 0.8142× | 2.528 → 4.684 | 80.7 → 80.7 | 66627 | 46478 → 65206 | 1494.691 → 166.19 | 80.0 → 80.4 |
| Ryzen | static-gzip | 1.1921× | 5.124 → 3.004 | 79.1 → 80.7 | 56242 | 55602 → 56198 | 36.976 → 167.833 | 79.2 → 79.2 |
| Intel | json-post | 0.9987× | 1.243 → 1.246 | 86.3 → 85.9 | 117274 | 117228 → 117208 | 5.907 → 5.549 | 87.1 → 87.0 |
| Intel | api | 1.0023× | 3.523 → 3.487 | 85.9 → 85.3 | 40687 | 40675 → 40674 | 2.232 → 2.082 | 85.1 → 85.0 |
| Intel | hello-pure | 1.0022× | 1.329 → 1.236 | 75.7 → 75.2 | 242026 | 241774 → 241905 | 10.168 → 9.495 | 75.7 → 75.3 |
| Intel | routes-pure | 1.0057× | 1.347 → 1.377 | 84.0 → 83.7 | 242232 | 242108 → 242098 | 10.636 → 8.404 | 83.4 → 83.5 |
| Intel | static-br | 1.0035× | 0.691 → 0.686 | 78.0 → 78.1 | 217255 | 217160 → 217121 | 12.174 → 7.857 | 77.7 → 77.6 |
| Intel | static-gzip | 1.002× | 0.689 → 0.702 | 77.8 → 77.6 | 215752 | 215632 → 215638 | 5.552 → 5.954 | 76.8 → 76.3 |

All pairs returned the expected statuses with zero errors. Ryzen load
40.81–63.50 and 81–85°C, Intel load 3.87–11.50 and 75–85°C. Intel
ratios stayed within 1% of baseline. Ryzen missed offered rates on
several rows. Static Brotli also missed the 3% saturation gate twice,
0.814× then 0.927× over seven more pairs. Static responses finish in
Rust before this prefix and both binaries have identical SHA-256.
A separate seven-round Tokio control on Ryzen, load 41.24, server 0,
client 4–11, bench/ab.sh oha -c 100 -z 5s after -z 1s, gave 1.224×
for the candidate and 1.213× for an identical baseline against itself.
Repeat on a quiet host before attributing a regression or a win.

The draft CI run on 30840d2 passed all 14 build/test jobs after retrying
a macOS x64 timeout. The worker exit cases passed on that first run.
A later local check closed an early multipart upload before the limit
response. The focused multipart suite passed all 15 on rerun. The
post-merge main workflow also saw an early close in a different
multipart case on macOS ARM and passed on retry. Cause unconfirmed.
The final npm run check retry passed 48 Rust, 479 default, 164 libuv
and 315 Express. The release rebuild reproduced the binary checksum.
All ten dashboard tests passed.


### Serialization and dispatch

Release 2140a02, Ryzen 9 5900X, load 41.23, 78°C, Node 24.22.1,
Tokio unpinned. Same profiler protocol as phase 1, oha -c 100 -n 180000
after -c 100 -n 30000. All 180,000 returned 200. The JSON helper
accounted for 24.2% of sampled time and 9,154 of its 9,330 position
ticks were at JSON.stringify. The largest anonymous native call was
flushReplies (2,411 samples), then queue.take (1,176) and the cookie
lookup (1,122). The handler closes over mutable state. Keep V8
serialization, including toJSON and property access semantics, and
reduce work on the encoded reply.

The Rust candidate writes the digest and HTTP date directly into the
libuv JSON wire buffer. Format the ETag length in place and encode
SHA-1's six triples and two remaining bytes without temporary strings.
Reserve dynamic and prepared response header space together. No body,
digest or Date reuse. A new Rust test initially failed to compile without
the append helper and passed against a weak 4 KiB Unicode vector. The
three-response fixture matched Express on both lanes. Focused tests
passed 51 Tokio and 50 libuv with one skip.

Five alternating pairs against 2140a02, Ryzen 9 5900X, load 32.05–43.51,
76–81°C, Node 24.22.1. One libuv server on CPU 6, client on 8–11,
oha -c 100 -n 50000 after -c 100 -n 22000. perf stat on the main thread
during the measured requests, user mode only. Every stack response was
200 and every JSON POST was 201. Median cost per response and wall rate
follow. Wall performance is sensitive to contention.

| Workload | Instructions | Cycles | req/s | p99 ms |
|---|---:|---:|---:|---:|
| realistic-stack | 270,719 → 268,891 | 304,078 → 293,414 | 9,372 → 10,714 | 28.63 → 17.87 |
| JSON POST | 26,176 → 24,778 | 28,828 → 27,686 | 49,197 → 48,025 | 6.48 → 7.81 |

Separate saturation smoke on Ryzen 9 5900X, load 22.88–28.98, 76–82°C,
three alternating pairs. Node 24.22.1, auto lane, oha -c 100 -z 5s -w
after -c 50 -z 1s, ordinary unpinned, pinned server CPUs 0–3 (0 at 1c),
client 4–11. No errors. Median paired candidate/base ratios were 1.288×
worker stack, 1.041× ordinary stack, 0.989× worker JSON POST, 1.037×
JSON POST at 1c and 0.952× at 4c. Investigate the last row before
claiming a win. Other builds were active, including a candidate build.

Discarded experiments, same host, Node, flags and zero errors.

- A compact header frame with late writeHead guards passed 64 Tokio
  and 61 libuv tests. Across five rotations on the worker stack it ran
  at 0.994× the Rust candidate. Removing the second libuv async scope
  ran at 0.869×. Load 20.99–27.69, 77–87°C. Keep the existing frame
  and context handling.
- Repeating RX-53's borrowed JSON input against the Rust candidate passed
  the JSON dispatch suite but lost all five 4c pairs (0.582×, load
  19.69–27.53, 76–83°C). On server 8–11 and client 0–3 with comparison
  order reversed, the Rust candidate reached only 0.658× the borrowed
  variant (load 31.19–40.96, 77–80°C). Keep RX-53's decision.

Candidate gate on Ryzen 9 5900X, Node 24.22.1. The first npm run check
missed offload p99 at 7.26 ms loaded vs 2.53 ms idle. The isolated test
passed. With process affinity 4–9 the unchanged check passed 49 Rust,
479 default, 164 libuv and 315 Express. npm run build reproduced the
measured binary. Both compatibility runs passed 1,261/1,261, both
fairness gaps peaked at 20 ms. Two unrestricted bridge gates, three
oha -c 500 -z 30s -w runs each, zero errors in both. At load 47.1,
51,253 vs 8,501 req/s (6.03× Express), RSS fell 10.5% so AC-5 failed.
At load 44.5, 44,856 vs 8,411 (5.33× Express), RSS fell 0.2%, all
three passed. Keep the phase in draft pending two-host comparisons.

### 2026-12-11 — Architecture checkpoint, opt-in only

Leave the stock gate open. The Intel Core i7-1360P comparison of
a69338b against 2140a02 (Node 24.22.1, auto lane, five alternating
pairs, oha -c 100 -z 5s -w after -c 50 -z 1s, unpinned ordinary, pinned
0/2/4/6 vs 8–15, CPU 0 at 1c) had zero errors. Paired ratios were
1.019× ordinary stack, 0.971× worker stack, 1.028× 1c POST,
0.988× 4c POST and 0.998× worker POST. That does not explain the
larger Ryzen 4c miss. Serialization alone is insufficient.

Test a disposable synchronous GET path against a69338b. Keep the
original closure, counter, 40 items, :id match, cookie read, fresh
JSON, weak ETag, security headers, CORS and combined stream write.
Replace only the two factory calls proposed in RX-55. Pass one compact
input to JS and return a JSON frame. Rust reads simple unsigned cookies
and prepares response headers. Unsupported inputs keep the npm chain.
This experiment has no effect on the shipped API or dashboard rows.

Ryzen 9 5900X, Node 24.22.1, auto lane. Five alternating pairs per
row, oha -c 100 -z 5s -w after -c 50 -z 1s, GET /api/items/7 with
cookie sid=abc and origin https://app.example. First prototype formats
the log in JS. Ratios are medians of paired throughput ratios. CPU
cost is median process CPU microseconds per success. Zero errors.

| Server / client CPUs | Baseline req/s | Opt-in req/s | Paired | CPU µs | RSS MiB |
|---|---:|---:|---:|---:|---:|
| Four workers 0–3 / 4–11 | 25,403 | 33,475 | 1.318× | 102 → 55 | 216 → 183 |
| Unpinned | 15,816 | 36,044 | 2.250× | 84 → 49 | 110 → 94 |
| Four workers 8–11 / 0–7 | 29,450 | 42,441 | 1.726× | 101 → 55 | 221 → 185 |
| Unpinned repeat | 10,572 | 19,633 | 1.912× | 96 → 58 | 112 → 91 |

Other builds were active, load 41–71 and 76–84°C. One worker pair
regressed. The repeats exceeded the 30% prototype threshold. These
are saturation probes, with no matched-rate latency claim.

On the same Ryzen and flags, CPU 0 vs 4–11, three alternating pairs
of stock express-rs via Hyper/libuv and node:http.createServer(app)
gave 7,669 vs 5,650 req/s, 0.737× paired, zero errors. Load 39–44,
79–81°C. Node HTTP used the compatibility middleware. This measures
the entire alternative stack, not parser cost in isolation. Keep Hyper.

Core i7-1360P, Node 24.22.1, same binaries, path, lane and oha flags.
Use CPUs 0/2/4/6 vs 8–15 for workers and CPU 0 vs 8–15 for one core.
At load 3–8, all five pairs in each layout exceeded 30% with zero errors.
Workers went from 93,437 to 148,638 req/s (1.595× paired), p99 4.89 to
1.48 ms, CPU 41.41 to 26.68 µs, RSS 238 to 198 MiB. Ordinary went
from 45,543 to 69,777 req/s (1.515× paired), p99 4.07 to 2.68 ms,
CPU 44.91 to 39.61 µs, RSS 116 to 94 MiB. Three one-core pairs gave
Hyper 34,668 vs node:http 29,419 req/s (0.853× Node/Hyper), zero errors.

Stock refresh at a69338b, Node 24.22.1, auto lane, three runs,
oha -c 100 -z 8s -w after -c 50 -z 2s. Raw RPS against Fulmine on
ordinary and four workers were 0.76× and 1.03× on Ryzen 9 5900X
(load 66.5), 0.94× and 0.72× on Core i7-1360P (load 8.2).
Both clean records rendered in Chromium with the corresponding Fulmine
and Go ratios. Keep these unchanged workload results on the dashboard.

The second prototype builds the combined log fields in Rust. JS adds
status and byte length and invokes the user stream. It samples time at
dispatch and schedules the write on nextTick. Verify finish, disconnect,
slow streams, ALS and middleware edits before considering a public API.
The 13-request cookie and fallback fixture and six-request lifecycle
fixture matched Express on both hosts and both lanes, including duplicate
names, malformed escapes, authorization, late middleware replacement,
HEAD, conditional 304 and handler throws. Compare status, payload, headers
excluding Date and connection metadata, and every line except timestamp.
A separate counter confirmed actual fast dispatch. Ryzen regression tests
passed 47 Tokio and 46 libuv with one skip. Loop fairness peaked at
21 ms Tokio and 16 ms libuv.

Ryzen 9 5900X, second prototype vs a69338b and Fulmine, five rotations
using the same 5s oha flags, auto lane, unpinned or 0–3 vs 4–11.
Median paired ratios were 2.237× stock and 1.764× Fulmine ordinary,
2.067× stock and 1.211× Fulmine with four workers. No request errors.
Worker p99 at saturation was 25.2 ms vs 17.0 ms for Fulmine. Two worker
pairs and one ordinary pair lost to stock. Heavy load makes the magnitude
uncertain. Keep the 2× gate open.

Bridge smoke for that binary on Ryzen 9 5900X, Node 24.22.1, three
oha -c 500 -z 30s -w runs per target. At load 40.9 all three checks
passed but saving the record failed outside Git. Repeated with RECORD=0
at load 44.2, 83,663 vs 11,436 req/s, zero errors, RSS −5.6%, AC-4/5/6
passed. This probes the bridge independently of the opt-in stack.

CI follow-up on the stock checkout. The Linux SSE test could drain both
32 KiB chunks before observing backpressure. Make one write at the
reported high-water mark. The macOS ARM flood test timed out, so destroy
its client and close outstanding connections in teardown even on failure.
The macOS cause remains unverified. Both tests passed locally on Express,
Tokio and libuv. With affinity 4–9, npm run check passed 49 Rust, 479
default, 164 libuv and 315 Express tests.

The release rebuild matched the a69338b baseline SHA-256. On Ryzen 9
5900X, load 46–51, 77–79°C, Node 24.22.1, libuv pinned to CPU 6 and
client to 8–11, five alternating pairs of oha -c 100 -n 50000 after
-c 100 -n 22000 returned all 200. Median main-thread perf stat user
instructions per request fell from 268,904 to 175,323 (−34.8%) and
cycles from 337,718 to 166,060 with the second prototype. Keep pursuing
the compact dispatch contract. Resolve completion ordering before
exposing adapters. The architecture checkpoint is separate from RX-54
acceptance and from RX-55 release readiness.

### 2026-12-12 — Opt-in snapshot rows stay separate

[RX-55](done/PRD-RX-55-native-cookies-access-logging.md#7a465a0--expresssnapshot-release-2026-12-12)
adds `express.snapshot()` and the libuv direct GET path. Its Intel rows
reach 3.52× and 2.23× Fulmine, but they change the application. The
unchanged realistic-stack measured 0.97× ordinary and 0.73× workers in
the 93c031e Intel record. Keep this PRD's stock criteria open.

### 2026-12-12 — Drop-in gap at 3f0322b, and the JSON.stringify bound

Intel i7-1360P, load 0.03, `OHA_CPUS=8-15 RUNS=3 DUR=5 bash
bench/workloads.sh stack-opt-in`, the same oha flags as above, zero
errors. Node 24.22.1
[record](../../bench/results/20261212-095315-workloads-3f0322b6.json);
Node 26.13.1 diagnostic with `stack-snapshot` added
[record](../../bench/results/20261212-100613-workloads-3f0322b6.json).
uWebSockets.js ships a Node 26 binary (ABI 147), so Fulmine runs on both.

| Row | Node 24 ordinary | Node 24 workers | Node 26 ordinary | Node 26 workers |
|---|---:|---:|---:|---:|
| Stock realistic-stack | 0.97× | 0.72× | 0.98× | 0.70× |
| Cookies adapter only | 0.96× | – | 0.92× | – |
| Logging adapter only | 0.97× | – | 0.92× | – |
| Both adapters, mutable data | 1.60× | 1.41× | 1.81× | 1.50× |
| Both adapters + `express.snapshot()` | 3.78× | 2.24× | 2.81× | 1.78× |

The libuv direct GET path raised the mutable four-worker row from 1.24×
(93c031e) to 1.41×. One adapter alone does not help. Each one leaves the
route on the generic Express chain, and only the pair lets the compact
dispatch take the route.

Measured on Ryzen with the bench payload: `JSON.stringify` of
`{ id, sid, n, items }` (2,270 bytes, 40 items) takes a best of 7.96 µs
on Node 24 (V8 13.6) and 4.21 µs on Node 26 (V8 14.6). On Intel Node 24,
the mutable row spends 12.8 µs of JS thread per request (78.4k req/s).
The snapshot row spends 4.9 µs (204k req/s), so the JS stringify of the
items is about 7.9 µs. 2× Fulmine needs 9.9 µs ordinary (Fulmine
50.6k req/s). Every server that serializes mutable objects in JS pays
this fixed cost, Fulmine too. So no change outside the stringify can bring
the mutable row to 2× on Node 24. A Rust walk over the live object costs
one napi call per property, about 280 calls for this payload, which is
slower than V8. A per-identity response cache would break Rule 3.

Drop-in recognition of the stock `cookie-parser` and `morgan` packages is
not provable. Both keep their options (secret, format, stream) in
closures, and a listen-time probe of `morgan` writes to the user's stream.
Even with recognition, the stock row could reach only the mutable
both-adapter result (1.60×, 1.41×).

Open decisions for the owner: accept the opt-in snapshot rows as the 2×
target, move the benchmark toolchain to Node 26 (a pin decision), or keep
the drop-in mutable-data target and accept that V8 bounds it.

Profile 2026-12-12, Ryzen 9 5900X at load 6–10: one express-rs process
pinned to CPU 2 (libuv lane) with both adapters and mutable data, oha
`-c 100` on CPUs 12–19, `perf record -e cycles:u -F 497` with
`--perf-basic-prof`. Result: 36,399 req/s, all 200. V8's JSON serializer
(`JsonStringifier::Serialize_`, `SerializeString`, `SerializeDouble`,
`FastDtoa`, `DoubleToStringView`, key and field lookups) takes about 42%
of user cycles. One `JSON.stringify` runs per request
(`lib/native.js` `JsonReply.json`). `String::Utf8Length` takes 3%. No
other symbol is above 1.3%. To reach 2× Fulmine on four workers, the
remaining 58% must shrink by more than half, and it is spread over
router, dispatch and libuv code with no single hot spot. A hand-specialized
JS serializer for this shape measured 7.95 µs against 7.46 µs for
`JSON.stringify` with identical output, so that lever is closed.

### 2026-12-12 — Stock realistic-stack profile: no express-rs hot spot left

Ryzen 9 5900X at load 8–10 (other agents), commit c24a811, one express-rs
process on the libuv lane pinned to CPU 2, stock `cookie-parser` and
`morgan`, oha `-c 100 -z 8s` on CPUs 12–19, `node --cpu-prof`.
`JSON.stringify` takes 23% of the JS thread. Native calls take 14%,
mostly `flushReplies` (the socket writes). The rest is many small slices:
router `next` 4.7%, then `morgan`, `cookie`, `ee-first`, `events`,
`nextTick` and express-rs request/response code, each under 2%.
A call counter over 2,000 requests shows 5 native calls per stock request:
`Request.header` ×2, `remoteAddress`, `watchAbort` and `flushReplies`.

Fulmine runs the same stock middleware and the same `JSON.stringify`, so
the stock row stays near 1.0×. Only a replacement of the stock packages'
work can move it, and the owner chose no `require()` interception
(2026-12-12). The stock row stays visible as the honest drop-in number.
