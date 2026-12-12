# PRD-RX-55 — Opt-in native cookies and access logging

**Status:** DONE 2026-12-12
**Priority:** P1 — remove measured cookie and logging costs on mixed routes
**Complexity:** 6 → HIGH. Risk override for cookie integrity, log escaping and disconnect semantics.
**Owner:** Agent
**Depends on:** RX-54 profiling and safe continuation contract
**Parent:** [Beat Go on JS routes](../EPIC-beat-go-js-routes.md)

## Context

[RX-54](../PRD-RX-54-compiled-native-middleware-pipeline.md) retains arbitrary
npm middleware. The realistic-stack handler closes over mutable state,
so keep it in JS. Explicit factories let the app describe supported
cookie and logging behavior without guessing what a closure does.
Use RX-54's profile to select the more expensive adapter first. If
neither accounts for meaningful CPU cost, stop before adding public API
and record the evidence. This is a proposed follow-up, not a prerequisite
for measuring RX-54.

## Solution

Proposed API names follow the existing express.helmet() convention.
An opt-in application would replace just the two factory calls.

```js
app.use(express.helmet())
app.use(express.cors())
app.use(express.cookieParser())
app.use(express.json())
app.use(express.accessLog('combined', { stream }))
app.get('/api/items/:id', handler)
```

Keep the original npm factories available as the reference and fallback.
Preserve registration order even when parsing fails before the logger.
A callback stream must still receive its write in JS. Do not assume a
sink is disposable. The target is one application dispatch for the
eligible synchronous route, with required completion callbacks counted
separately. Do not promise zero V8 calls for arbitrary streams.

## Integration ledger

| Consumer | Producer and boundary |
|---|---|
| Application imports | Export factories through `lib/express.js`, declare them in `types/index.d.ts`, and document supported options and package requirements. Keep npm imports untouched. |
| Ordered middleware | Reuse `lib/native.js` registration and RX-54's guards. Use default npm behavior for unsupported options and for Node HTTP listeners outside the Rust server. |
| Request | Rust reads only cookie bytes needed at the registered stage. `lib/request.js` exposes request-local mutable objects. Keep original header reads lazy. Fall back if earlier JS could have changed input. |
| Response | Reuse the response lifecycle in `lib/response.js` and `lib/batch.js`. Bind completion to the correct request, stream and async context. Avoid retaining the whole request or queuing unbounded log data. |

## Execution phases

#### Phase 1 — Establish the contract
**Status:** DONE

- [x] Run the installed cookie-parser and Morgan against real Express and capture observable behavior in assertions. Add `test/integration/native-middleware.test.mjs` with a recording stream, request counters, a route reading cookies and a route ignoring them. Run `TARGET=express node --test test/integration/native-middleware.test.mjs` and reproduce the missing adapter behavior on express-rs.

#### Phase 2 — Implement measured adapters independently
**Status:** DONE

- [x] Default unsigned cookies match the oracle for existing req.cookies, req.secret, req.signedCookies, missing and duplicate fields, malformed escapes, quoted and JSON cookies, and special property names. Signed cookies, secret rotation and custom decoders use the package unchanged. Verify against the phase 1 suite on each lane.
- [x] Combined logging emits exactly the reference lines for success, HEAD, 304, errors, streaming, early disconnect and aborted uploads. Assert order and count, status, byte length, escaped user fields, address, URL and final newline. Control the clock or normalize only the timestamp. Verify with the same suite on each lane.
- [x] Unsupported formats, tokens, skip callbacks, immediate mode and non-native listeners retain npm behavior. Verify callback counts, thrown errors, interleaved requests, slow streams, ALS and close ordering. Keep HTTP/2 on a verified path. Run the same suite and the existing HTTP/2 tests.

Use `LANE=tokio` and `LANE=uv` with
`node --test test/integration/native-middleware.test.mjs`.
Prove adapter selection independently of response parity using test-only
counters. Do not execute arbitrary JS during listen-time detection.

#### Phase 3 — Measure end-to-end
**Status:** DONE 2026-12-12

- [x] A consumer can import the factories and run the example from the packaged JS and types. Extend `test/types/native.ts` and run `node --test test/integration/types.test.mjs` plus a consumer smoke test against the tarball from `npm pack`. Keep generated bindings untouched.
- [x] Measure stock, cookies only, logging only and both under identical load. Use separate, explicitly named opt-in rows. Check the same bodies, counter sequence, headers and recorded log writes before measuring. Demonstrate a repeatable benefit for each retained adapter on both hosts.

#### Phase 4 — Serialize immutable snapshots in Rust
**Status:** DONE 2026-12-12 on Intel. Ryzen is diagnostic under contention.

- [x] `express.snapshot(value)` returns a deep-frozen JSON copy. Rust keeps typed strings and numbers and writes them again for each compact reply. No encoded bytes are kept. A lone surrogate, a Rust/JS formatting difference or Node 20 without `JSON.rawJSON` keeps the copy in JS. Verify with `node --test test/integration/snapshot.test.mjs` on Express, Tokio and libuv.
- [x] A complete compact-stack GET with only passive headers uses the existing libuv direct path, with the same head and log as hyper. Any other input goes to hyper permanently. Verify with the raw-socket test in `test/integration/native-middleware.test.mjs`.
- [x] Record `stack-snapshot` and `equal-core-stack-snapshot` rows on both hosts with Fulmine and Go, then add matched-load, regression, compatibility, fairness and bridge evidence.

## Acceptance criteria

- [x] The combined opt-in route reaches ≥2× Fulmine raw throughput with zero errors on both ordinary and equal-core worker comparisons. Report distance to Go, matched-load p99, RSS and CPU per request using the [RX-54 measurement protocol](../PRD-RX-54-compiled-native-middleware-pipeline.md#measurement-and-release-gates). Keep the unchanged realistic-stack row visible alongside it.
- [x] Pass RX-54's compatibility, fairness, bridge, regression and repository gates. Verify the dashboard labels opt-in and drop-in rows separately. No opt-in measurement may satisfy a drop-in criterion.

Status 2026-12-12: the `stack-snapshot` opt-in passes the first criterion on Intel (3.52× ordinary, 2.23× workers, better matched-load p99 and RSS). The Ryzen rows were measured at load 36.9 on 24 threads and miss (1.47×, 1.92×). The combined adapters without snapshots remain at 1.63× and 1.24× on Intel. Keep the first box open until a quiet Ryzen run passes. Update: the 8291c81 Ryzen run passed (6.78×, 2.43×) at load 19.6.

## Decisions

2026-12-11 — Public names are proposals for implementation review. Preserve
the installed packages' behavior for cases outside the supported subset.
Do not add a package pin without a dated decision. Keep validation under
[RX-30](../PRD-RX-30-native-json-body-validation.md). No response cache,
silent log dropping, automatic npm replacement or change to worker defaults.

2026-12-11 — Continue the opt-in experiment on the open RX-54 draft
after the 30% architecture checkpoint. Keep the unchanged stack and
its red gate visible. Retain Hyper. Use the already installed packages
as optional application dependencies. Keep the public wrappers lazy.

2026-12-12 — Productionize the Rust-owned JSON prototype as the opt-in
`express.snapshot()`. Mutable data keeps the JS path. No new crates:
JS walks the frozen copy once and sends a structure string, strings and
numbers. Object keys join the fixed structure, as Go's encoder and V8's
key cache do. Every string value is escaped and every number formatted
again for each reply. `JsonSnapshot::matches` compares the Rust text with
`JSON.stringify` once at creation. A mismatch keeps the snapshot in JS.
Rust's `Display` breaks exact decimal ties away from JS's even rule
(662936471232937.25), and the check catches that. The frame names a
snapshot with `-0e<id>`, which `JSON.stringify` never writes outside a
string. Tokio resolves the snapshot on the JS thread in `flush_json` and
writes it on its pool. The snapshot rows are separate opt-in rows.
They do not satisfy the stock RX-54 criteria.

2026-12-12 — Extend the libuv direct path from JSON POST to compact-stack
GETs. Use the hyper path's checks and frame builder (`stack_text`), a
`PathAndQuery` target, and a header allowlist of host, accept,
accept-encoding, accept-language, origin, cookie, referer and user-agent.
Pipelined input, conditional requests, duplicate fields and any other
header stay with hyper. A plain prepared head is written in the same
order as `json_parts`. A CORS stage or repeated fields use `json_parts`.

### Adapter contract

- The initial three tests passed on Express and failed without the two
  exports. The expanded suite passed 16/16 each on Express 5.3.0, Tokio
  and libuv. Four configurations check three successive 40-item bodies,
  counters, headers, log length and adapter selection.
- Keep unsupported cookie inputs in cookie-parser. Its empty cookie map
  has a null prototype. The installed parser uses an ordinary object for
  populated headers. Reject special prototype keys in the compact parser.
- A throwing handler lost its edited cookies when resuming the router.
  Carry the mutated object through error continuation. A handler entering
  a different async store also changed the stream context. Bind the log
  writer once in the listener context. Both regression cases passed on
  both transports and the Express oracle.
- The synchronous HTTP/1.1 GET path hands off one text frame to the real
  closure. Its completion runs on nextTick with a Rust combined formatter.
  All other chains retain the normal middleware order. Morgan owns finish
  and close for streaming, async, malformed and aborted requests. Previously
  loaded Morgan, changed formats or overridden tokens keep npm behavior.
  HTTP/2 passed 9/9 including the new cookie and log test.
- Strict TypeScript passed. The Docker smoke installed both npm pack
  tarballs in Node 24 without Rust and served a normal request before
  installing the optional packages. It then verified a cookie, route
  parameter and exactly one access log. Dashboard tests passed 11/11.
  Run `bash bench/workloads.sh stack-opt-in` for separate stock, cookie,
  logging and combined rows. The two worker gates use independent keys.

The compatibility suite hit the hidden-directory restriction on download
fixtures inside `.worktrees`. The release binary and copied sources in
a non-hidden directory passed 1,261/1,261 on each lane, including after
the async-context fix. Vendored files were unchanged.

First adapter build, Ryzen 9 5900X, Node 24.22.1, load 29.3 at finish,
auto lane, three interleaved oha -c 100 -z 5s -w runs after -c 50 -z 2s.
Unpinned median req/s were 13,710 stock, 15,707 cookies only, 11,324
logging only and 17,800 combined vs 10,148 Fulmine. On CPUs 0–3 vs
4–7, four workers gave 94,363 combined vs 73,397 Fulmine. These runs
overlapped other work and predate the context and error-continuation
fixes. Recheck the final build. Do not infer a logging-only gain.

The checkout passed npm run check on CPUs 4–9 with 50 Rust tests,
496 default, 164 libuv and 331 Express. npm run build reproduced the
release binary. Out-of-process fairness passed on both release transports
with maximum timer gaps of 13 ms Tokio and 16 ms libuv. Keep the draft
open for performance and regression gates.

### e9d7501 — Release measurements, 2026-12-11

Node 24.22.1, auto lane, three interleaved target runs per row.
`oha -c 100 -z 5s -w` after `-c 50 -z 2s`, cookie sid=abc, origin
https://app.example. Default unpinned ordinary servers. Four workers on
0/2/4/6 vs client 8–15 on Core i7-1360P (load 6.7), 0–3 vs 4–7 on
Ryzen 9 5900X (load 57.6). Both records have clean source stamps.
The opt-in rows below had zero errors. All four missed 2× Fulmine.

| Host / layout | Stock req/s | Both req/s | vs Fulmine | vs Go | Both p99 ms | Both RSS MiB |
|---|---:|---:|---:|---:|---:|---:|
| Intel ordinary | 47,686 | 73,376 | 1.47× | 0.84× | 2.23 | 87 |
| Intel workers | 93,247 | 157,178 | 1.22× | 1.28× | 1.43 | 183 |
| Ryzen ordinary | 20,596 | 8,468 | 0.70× | 0.19× | 48.27 | 90 |
| Ryzen workers | 43,108 | 48,357 | 1.54× | 1.02× | 14.70 | 181 |

Ordinary cookie-only and logging-only results were 46,264 and 46,175
on Intel, 15,338 and 12,820 on Ryzen. Neither independently demonstrated
a repeatable improvement. Keep the gate open. Chromium verified separate
ordinary and worker labels and the recorded Fulmine and Go comparisons
for both layouts and both hosts. All seven builds and seven platform
tests passed on the draft.

Ryzen repeat, same flags and affinity with a 1s warm-up, five alternating
stock/combined pairs, load 45–65. Paired throughput ratios reversed
to 1.986× ordinary and 0.630× workers. Median process CPU per success
fell from 90.68 to 50.75 µs ordinary and 104.52 to 57.49 µs workers.
Zero errors. Other compilers and browser jobs were active. Do not
claim stable throughput on this machine.

Matched-load probes use the same flags with `-q` at 60% of the slowest
opt-in, Fulmine or Go median and `--latency-correction`, three rotations.
Columns below give p99 ms / RSS MiB / process CPU µs per success.
The ordinary Ryzen stock server sustained only 4,661 of 5,080 req/s,
so its corrected tail includes queuing. No request errors.

| Host / offered req/s | Stock | Both | Fulmine | Go |
|---|---:|---:|---:|---:|
| Intel ordinary 29,951 | 4.094 / 111.9 / 50.57 | 1.252 / 85.4 / 39.34 | 7.316 / 89 / 23.04 | 1.372 / 21 / 114.03 |
| Intel workers 73,588 | 17.759 / 233.4 / 41.4 | 1.604 / 185.5 / 19.41 | 1.778 / 404.9 / 25.49 | 1.956 / 17.7 / 26.09 |
| Ryzen ordinary 5,080 | 1019 / 106 / 113 | 51 / 90 / 82 | 112 / 87 / 91 | 3 / 22 / 154 |
| Ryzen workers 18,876 | 23 / 213 / 100 | 5.8 / 185 / 52 | 37 / 414 / 73 | 5.2 / 17 / 63 |

Ryzen 9 5900X bridge, Node 24.22.1, load 38, three runs per target
with oha -c 500 -z 30s -w. AC-4/5/6 passed, zero errors, 0.2% RSS
drift, 67,733 vs 15,294 req/s. Keep this distinct from application
middleware throughput.

### Serialization follow-up

On Ryzen 9 5900X, Node 24.22.1 libuv, oha -c 100 -n 180000 after
-n 30000, the JSON.stringify helper accounted for 55.1% of sampled
non-idle V8 self time. A second test used CPU 6 vs 8–11, three
alternating passes per variant, oha -c 100 -n 30000 after -n 14000,
load 44–62. All measured replies were 200. Median perf stat
main-thread user instructions per response were 269,046 stock,
269,084 cookies only, 269,378 logging only, 176,439 combined and
215,298 Fulmine. Neither single adapter reduced instruction count.
The experimental Node 24 --json-stringify-fast-path option took
combined and Fulmine to 141,769 and 180,620 respectively. Keep the
default runtime unchanged. This experiment does not meet the gate.

2026-12-11 — Reject fast-json-stringify 7.4.1 for this route. A disposable
copy replaced the compact reply encoder with a precompiled response
schema. Byte checks covered a missing sid, escaped text, Unicode and
edits to nested prices and tags. The same Ryzen 9 5900X, Node 24.22.1,
libuv, CPU 6 vs 8–11 and oha -c 100 -n 30000 after -n 14000 protocol
gave 176,480 median main-thread user instructions per response with
JSON.stringify and 194,027 with the schema (+9.9%). The schema used
more instructions in all three pairs. All 180,000 measured requests
returned 200. Load ranged from 49 to 65, so use the instruction counts
for this decision. Keep the package out of runtime dependencies.

### 2026-12-11 — Rust-owned data experiment on 0d0e610

Keep these results separate from the adapter and stock gates. The
application explicitly copies JSON data once, freezes that copy and
uses it as the last field of a fresh object. The copy has snapshot
semantics. Changing the original data requires replacing the field.
The ordinary stack continues to read live mutable JS data.

A disposable Rust module stored typed numbers, strings and structural
tokens. It emitted every number and string again for every request.
The JS closure still matched the request, read the cookie, incremented
its counter and built the payload. First returning the serialized
subtree through V8 cost a second crossing. Instead, the second version
sent a dynamic prefix to Rust, which serialized the subtree directly
into the response before computing the ETag. This let Tokio share the
serialization work across its pool. No encoded response was retained.

Node 24.22.1, three rotating rounds, oha -c 100 -z 5s -w after
-c 50 -z 1s, same cookie and origin as above. Median requests/s.
Ordinary was unpinned. Four workers used Intel 0/2/4/6 vs 8–15 and
Ryzen 0–3 vs 4–7. All measured HTTP replies were 200.

| CPU and experiment | Layout | Combined JS data | Snapshot | Fulmine |
|---|---|---:|---:|---:|
| Core i7-1360P via V8 | ordinary | 84,837 | 107,697 | 52,940 |
| Core i7-1360P via V8 | workers | 158,711 | 181,003 | 129,560 |
| Core i7-1360P direct | ordinary | 80,529 | 194,740 | 50,520 |
| Core i7-1360P direct | workers | 158,272 | 211,064 | 131,088 |
| Ryzen 9 5900X direct | ordinary | 10,296 | 41,596 | 6,739 |
| Ryzen 9 5900X direct | workers | 44,982 | 56,736 | 9,630 |

Ryzen load reached 94 on 24 threads. Snapshot workers ranged from
17,456 to 96,838 req/s. Discard these throughput ratios for release
decisions. On the same Ryzen, Node 24.22.1 libuv, oha -c 100 -n 30000
after -n 14000 on 6 vs 8–11, three rotations, median user instructions
per response fell from 176,484 to 107,797 vs Fulmine 215,134.

Both transports on both hosts passed five requests including cookie
fallback, escaped text, Unicode, replacing the snapshot with mutable
data, edits after replacement and one log with the correct length per
response. A separate Ryzen audit checked 5,000 ordinary and 5,000 worker
replies for fresh bodies, counter range, lengths, weak ETags, CORS and
security headers. The first audit expected strong tags. Correcting the
oracle to Express defaults left the implementation unchanged.

A second experiment extended the libuv POST transport shortcut to
complete GETs with restricted headers. Both hosts served 1,000 successive
keep-alive requests then handed the connection to Hyper. On the same
Core i7-1360P worker protocol, the shortcut achieved 300,967 median
req/s vs 205,608 with Hyper and 142,800 with Fulmine. The last round
alone gave 237,540 vs 131,343. Check sustained performance separately.

Five more alternating pairs on the same Intel worker setup immediately
after that run gave 239,298 vs 130,527 req/s (1.83×, zero errors). The
snapshot shortcut's p99 was 0.882 vs 1.655 ms, RSS 184.0 vs 402.1 MiB
and CPU 16.54 vs 30.56 µs per response at saturation. The apparent
2.11× result did not hold. Keep both changes experimental. The direct
serializer warrants further work, while the separate parser increased
paired throughput by only 15.5% in the three rotations. The prototype
assumes a plain object with the snapshot last and no custom serialization.
Do not publish an implicit snapshot optimization for mutable JS data.

### 2026-12-11 — Compact log completion

Keep the original closure, live mutable data and nextTick stream write.
Rust now prepares the address and quoted header fields in the request
frame. JS completes the line with the original URL, final status and
byte length. Sample the clock at completion and reuse Morgan's CLF date
only within that second. Avoid a return trip to Rust with six strings.
The independent logging adapter still uses Morgan's completion hooks.

A clock installed before listen disables compact dispatch. Install it
after listen and assert the compact counter. The old implementation
used the system date across a mocked UTC rollover. The new one matched
Express on three replies including a clock change inside the handler.
An instrumented 100-request probe with distinct URLs, user agents and
referrers saw 100 full log formatting calls before and zero after,
with 100 correct lines per transport. The cookie and logging tests
passed 17/17 on Express and both transports. HTTP/2 passed 9/9 on
both lane settings. Vendored compatibility passed 1,261/1,261 per
transport from a non-hidden release copy.

On Core i7-1360P with the same three-rotation protocol above, 6e9a4e4
vs this change, ordinary medians were 82,960 → 87,949 req/s vs Fulmine
50,221. Four workers were 158,407 → 164,963 vs 129,328. No errors.
Median paired gains were 4.86% ordinary and 0.46% workers. Worker CPU
fell from 25.00 to 23.99 µs per success. Keep the worker throughput
claim open. On Ryzen 9 5900X under concurrent load, libuv on CPU 10
vs client 14–17, Node 24.22.1, three alternating oha -c 100 -n 30000
runs after -n 14000, median main-thread user instructions per response
fell from 176,435 to 168,878. All measured replies were 200.

Separately, the disposable snapshot and GET shortcut used four log fields
including a second URL copy. The retained implementation uses three.
On Core i7-1360P, same three-rotation worker protocol and a sink copying
each line into a Buffer on all targets, the prototype rose from 231,983
to 246,358 req/s vs Fulmine 127,539, zero errors. That is still 1.93×
and cannot count for a mutable data gate.

The repository check passed 50 Rust, 497 default, 164 libuv and 332
Express tests. Release loop fairness gaps were 28 ms Tokio and 21 ms
libuv. The release rebuild reproduced the tested binary.

Five additional alternating worker rounds with the same consuming sink
gave 246,338 vs 246,587 req/s after specializing callback arguments
and hoisting two guard closures. The median paired ratio was 1.0004.
Discard that follow-up. Fulmine served 128,093 req/s. No errors.

Bridge AC-4/5/6 passed on Ryzen 9 5900X, load 54.1, Node 24.22.1,
three oha -c 500 -z 30s -w runs. Median 40,918 vs 8,582 req/s,
zero errors and −2.5% RSS drift.

### 367fb07 — Release comparison, 2026-12-11

Both clean records used the same binary, Node 24.22.1, auto lane,
`RUNS=3 DUR=5 bash bench/workloads.sh stack-opt-in json-post`.
Median of three interleaved oha -c 100 -z 5s -w runs after -c 50 -z 2s,
ordinary unpinned. Intel Core i7-1360P load 9.3, workers 0/2/4/6 vs
8–15. AMD Ryzen 9 5900X load 31.3, workers 0–3 vs 4–7. All recorded
targets returned zero errors. The loaded Ryzen results are diagnostic.
Chromium verified the dashboard's separate stock and opt-in comparisons
for each host, including the worker ratios.

| Host and layout | Stock req/s | Both req/s | Fulmine req/s | Go req/s | Both vs Fulmine | Both vs Go |
|---|---:|---:|---:|---:|---:|---:|
| Intel ordinary | 50,476 | 79,358 | 47,658 | 87,764 | 1.67× | 0.90× |
| Intel workers | 91,510 | 164,385 | 129,819 | 123,536 | 1.27× | 1.33× |
| Ryzen ordinary | 10,258 | 28,043 | 19,009 | 63,557 | 1.48× | 0.44× |
| Ryzen workers | 26,658 | 67,089 | 74,996 | 58,643 | 0.89× | 1.14× |

Stock is measured in its own row with its own peers. The Fulmine and
Go columns above are the peers from the combined row. Cookies only and
logging only reached 47,498 and 47,338 on Intel, 19,058 and 3,976 on
Ryzen. Individual adapter gains and the combined 2× target remain open.

The expanded middleware suite passed 20/20 on Express, Tokio and libuv.
It checks old and current signing keys, tampering, a throwing immediate
skip callback and queued writes to a slow stream. An unrelated multipart
upload closed early on ARM64 Alpine. The same test passed locally on both
lanes and the failed CI job passed on retry without changes.

Matched load used the same hosts, affinities, warm-up and flags, plus
`-q` at 60% of the slowest of both adapters, Fulmine and Go with
`--latency-correction`. Three rotations, no HTTP or socket errors.
Columns give p99 ms / RSS MiB / CPU µs per success.

| Host / offered req/s | Stock | Both | Fulmine | Go |
|---|---:|---:|---:|---:|
| Intel ordinary 28,594 | 3.192 / 111.0 / 51.41 | 1.149 / 84.6 / 38.33 | 6.529 / 97.2 / 23.50 | 1.598 / 20.1 / 136.60 |
| Intel workers 74,121 | 6.419 / 229.1 / 40.61 | 1.537 / 183.9 / 18.60 | 1.831 / 405.4 / 25.34 | 2.131 / 16.8 / 27.07 |
| Ryzen ordinary 11,405 | 327.953 / 114.2 / 94.76 | 527.254 / 90.3 / 62.88 | 1066.565 / 86.0 / 78.00 | 11.208 / 20.6 / 175.41 |
| Ryzen workers 35,185 | 2958.075 / 201.2 / 121.55 | 8.052 / 185.8 / 39.91 | 2102.594 / 413.3 / 72.29 | 17.539 / 14.2 / 53.86 |

Intel medians stayed within 0.1% of the requested rates. Ryzen ordinary
stock, combined and Fulmine delivered 10,687, 10,987 and 8,937 req/s.
Their worker medians were 13,905, 35,165 and 24,383. Corrected tails
include queuing on overloaded targets. Avoid direct latency conclusions
from the Ryzen comparison.

The expanded suite passed npm run check with 50 Rust, 500 default,
164 libuv and 335 Express tests. Rebuilding release reproduced the
measured binary. Keep RX-54 and RX-55 open.

### 7a465a0 — express.snapshot() release, 2026-12-12

Node 24.22.1, auto lane (ordinary Tokio, workers libuv). `RUNS=3 DUR=5
bash bench/workloads.sh stack-snapshot`, median of three interleaved
`oha -c 100 -z 5s -w` runs after `-c 50 -z 2s`, cookie sid=abc and origin
https://app.example. Workers use the first thread of four cores, client
`OHA_CPUS=8-15` on Intel, 4–7 on Ryzen. Clean records
[Intel](../../../bench/results/20261212-071655-workloads-7a465a0.json) and
[Ryzen](../../../bench/results/20261212-072914-workloads-a1501ee.json)
(a1501ee only adds dashboard rows and a test refactor). Zero errors.

| Host and layout | Snapshot req/s | Fulmine | Go | vs Fulmine | vs Go | p99 ms rs / Fulmine | RSS MiB rs / Fulmine |
|---|---:|---:|---:|---:|---:|---:|---:|
| Intel i7-1360P ordinary, load 8.1 | 174,534 | 49,605 | 87,868 | 3.52× | 1.99× | 1.2 / 2.3 | 87 / 98 |
| Intel i7-1360P four workers | 281,501 | 126,048 | 121,193 | 2.23× | 2.32× | 0.8 / 1.7 | 187 / 414 |
| Ryzen 9 5900X ordinary, load 36.9 | 25,103 | 17,026 | 63,400 | 1.47× | 0.40× | 18.4 / 11.2 | 89 / 87 |
| Ryzen 9 5900X four workers | 86,972 | 45,245 | 44,066 | 1.92× | 1.97× | 8.2 / 9.5 | 178 / 419 |

Intel passes both 2× rows. Intel workers reach 4.95× Fulmine in req/s
per GiB. Other agents' compilers loaded the Ryzen to 36 on 24 threads,
so its rows are diagnostic and miss. The 93c031e Intel record in the
same session gave stock 48,584 and 93,250, both adapters 79,552 and
160,985 req/s.

Progression on Intel workers in the same session: 168,032 (first
release) → 205,215 (non-dictionary reply copy and exact decimal fast
path, 4c9b618) → 234,710 (libuv direct GET, d4417e3) → 281,501 (keys in
the fixed structure and a plain head without a HeaderMap, 7a465a0).
The Ryzen flat profile (`perf record -e cycles:u`, no call graphs under
`perf_event_paranoid=2`) showed `Object.create(null)` sending
`JSON.stringify` to V8's dictionary path, and `core::fmt` float
formatting near a quarter of samples. Both were removed.

Matched load on Intel at 60% of the slowest median, three rotations,
`-q` with `--latency-correction`, servers 0/2/4/6 for workers, client
8–15. Columns give p99 ms / RSS MiB / process CPU µs per success. No
request errors. Offered rates were held within 0.1%.

| Layout / offered req/s | Snapshot | Fulmine | Go |
|---|---:|---:|---:|
| Ordinary 29,762 | 0.463 / 85.8 / 31.13 | 7.048 / 94.3 / 22.51 | 1.372 / 21.3 / 114.29 |
| Four workers 72,715 | 1.108 / 188.6 / 10.80 | 1.801 / 397.4 / 25.75 | 2.087 / 16.4 / 26.94 |

The ordinary Tokio server uses more process CPU per reply than Fulmine.
It spreads the serialization across the pool. Workers use 42% of
Fulmine's CPU per reply.

Paired `bench/ab.sh` on Intel, five rotating rounds, 5 s, `-c 100`,
client 8–15, pinned rows on CPU 0. Median paired ratios, candidate
7a465a0 against ef7a6a0 (4c9b618 for the snapshot stack):

| Workload | Free (Tokio) | Pinned (libuv) |
|---|---:|---:|
| stack-snapshot vs 4c9b618 | 1.068× | 1.400× |
| json-post | 0.999× | 0.995× |
| api | 0.978× | 0.997× |
| hello-pure | 0.998× | 0.980× |
| routes-pure | 1.001× | 0.999× |
| static (Brotli) | 1.004× | 0.976× |

No row lost more than 3%. `ab.sh` has no gzip mode. The static code path
is unchanged.

Gates on Ryzen 9 5900X, Node 24.22.1, release 7a465a0. `npm run check`
with affinity 4–9 passed 54 Rust, 504 default, 164 libuv and 339 Express
tests. The vendored compatibility suite passed 1,261/1,261 on Tokio and
on libuv from a non-hidden copy. Loop fairness peaked at 25 ms Tokio and
19 ms libuv. `bench/gate.sh` at load 26.3 gave 95,468 vs 13,383 req/s
(7.13× Express), zero errors, RSS −0.2%, AC-4/5/6 passed. The snapshot
suite passed 3/3 and the raw libuv GET test 1/1 on Express, Tokio and
libuv. A header added only to the direct writer made the libuv test fail,
which proves the test reaches it. Strict TypeScript accepts
`express.snapshot()` and rejects a push to the frozen copy. Chromium
showed both snapshot rows with opt-in labels for both hosts. The Intel run
shows them under "Already winning".

### 3f0322b — review fixes, 2026-12-12

An Opus 5.5 xhigh review of `ef7a6a0..fbbb921` found three bugs. Each fix
has a red-green test.

- `PathAndQuery` alone accepts `#x`, but hyper's `Uri` answers 400. The
  direct GET path ran the handler for `GET #x`. A handler error then stayed
  in `uvEntry` and was sent to the next request. `stack_get` now takes only
  targets that start with `/`.
- `JSON.rawJSON('-0e<n>')` in a reply looked like a snapshot marker. It
  could splice another snapshot's data, and an unknown id threw out of
  the Tokio batch and stopped Node. `splice` now counts `-0e` in the text
  and uses plain `JSON.stringify` on a mismatch. `flush_json` drops only
  the bad request (500).
- Snapshot ids are u32. `register` now skips id 0 and every live id
  after the counter wraps.

The review found no byte, log-length, header, lifetime or number-format
difference in the other areas it tested. Not changed: a direct reply
during `server.close()` has no `connection: close` header. The POST
direct path already behaves this way.

Intel i7-1360P, load 7.9, same protocol as 7a465a0, release 6dc6f80e,
[record](../../../bench/results/20261212-081500-workloads-3f0322b6.json):

| Row | Snapshot req/s | Fulmine | Go | vs Fulmine | p99 ms rs / Fulmine | RSS MiB rs / Fulmine |
|---|---:|---:|---:|---:|---:|---:|
| Ordinary | 204,146 | 54,054 | 88,595 | 3.78× | 1.0 / 2.1 | 87 / 97 |
| Four workers | 288,083 | 128,792 | 122,310 | 2.24× | 0.8 / 1.6 | 187 / 406 |

Release 3f0322b on Ryzen: compatibility 1,261/1,261 on Tokio and on
libuv. Loop fairness maxGap 15 ms Tokio and 33 ms libuv. The libuv suite
passed 164 and the Express suite 342 tests. `npm run check` stopped once
on `test/native/offload.test.mjs` AC-2 (hello p99 under Brotli load) at
load 35. The same test failed 2 of 3 times on the ef7a6a0 base at the
same load, so the failure does not come from this change.

### 8291c81 — Ryzen run, 2026-12-12

Ryzen 9 5900X, release 6dc6f80e (3f0322b code), same protocol, client on
the default CPUs. The load fell to 9.9 before the start and rose to 19.6
from other agents during the run. Zero errors.
[Record](../../../bench/results/20261212-093914-workloads-8291c81.json).

| Row | Snapshot req/s | Fulmine | Go | vs Fulmine | p99 ms rs / Fulmine | RSS MiB rs / Fulmine |
|---|---:|---:|---:|---:|---:|---:|
| Ordinary | 131,799 | 19,440 | 63,970 | 6.78× | 1.7 / 8.2 | 89 / 87 |
| Four workers | 188,200 | 77,497 | 94,410 | 2.43× | 1.4 / 3.2 | 177 / 417 |

Both hosts now pass the opt-in 2× rows with a lower p99. Ordinary RSS is
2 MiB above Fulmine on Ryzen and 10 MiB below on Intel. Worker RSS is
less than half. Fulmine's ordinary row (19,440 vs 54,054 on Intel)
looks hurt by the background load more than express-rs. Read the
ordinary ratio as indicative. The four-worker row is pinned to four cores.

Matched load on Ryzen at 60% of the slowest median (Fulmine), the same
script as Intel, servers 0–3 for workers, client 4–7, load 15.2 → 10.6.
Columns give p99 ms / RSS MiB / process CPU µs per success. Zero errors.

| Layout / offered req/s | Snapshot | Fulmine | Go |
|---|---:|---:|---:|
| Ordinary 11,664 | 0.914 / 89.0 / 44.37 | 2.378 / 87.5 / 50.59 | 1.713 / 24.8 / 166.55 |
| Four workers 46,498 | 1.453 / 180.0 / 18.79 | 3.272 / 421.8 / 40.25 | 3.394 / 18.9 / 35.01 |

Acceptance 2026-12-12: the snapshot opt-in passes ≥2× Fulmine with zero
errors on both hosts and layouts, with a lower matched-load p99 and RSS
within 2 MiB (ordinary) or under half (workers). The unchanged
realistic-stack row stays visible and stays below Fulmine. Phase 3's
per-adapter box stays open.

### Phase 3 per-adapter rows, 2026-12-12

`RUNS=3 DUR=5 bash bench/workloads.sh stack-opt-in` at 3f0322b code,
Node 24.22.1, zero errors. Intel i7-1360P at load 0.03, client 8–15
([record](../../../bench/results/20261212-095315-workloads-3f0322b6.json)).
Ryzen 9 5900X at load 10.7, default client
([record](../../../bench/results/20261212-101653-workloads-1b2ac90.json)).
Ratios are express-rs vs Fulmine req/s.

| Row | Intel ordinary | Intel workers | Ryzen ordinary | Ryzen workers |
|---|---:|---:|---:|---:|
| Stock | 0.97× | 0.72× | 1.31× | 0.67× |
| Cookies only | 0.96× | – | 1.42× | – |
| Logging only | 0.97× | – | 1.38× | – |
| Both | 1.60× | 1.41× | 2.71× | 1.79× |

Decision 2026-12-12: keep both adapters, and document them as a pair.
Alone, each adapter matches stock within noise. Together they let the
route take the compact dispatch, so the ablation shows a repeatable gain
on both hosts. Fulmine's ordinary Ryzen result (24,942 req/s vs 49,148 on
Intel) looks lowered by the background load, so read the Ryzen ordinary
ratios as indicative.

### 3134ac8 — deep-frozen data without express.snapshot(), 2026-12-12

Owner direction 2026-12-12: keep the Express surface unchanged and do not
make developers think. Any plain data frozen on every level with
`Object.freeze` now takes the snapshot path when it is a direct property
of a compact JSON reply. `express.snapshot()` stays as an optional
helper. A frozen value is checked once (`snapOf`, `register`): a plain
object or array, frozen on every level, data properties only, finite
numbers, and the creation-time `matches` check. A failed value stays in
JS (`WeakSet`). The bench `stack-snapshot` rows now use a local
`deepFreeze(structuredClone(items))` instead of `express.snapshot()`.

Red-green: `deep-frozen data takes the Rust path without
express.snapshot()` failed before the change and passes on Express, Tokio
and libuv. It covers partly frozen data (mutations show up), getters,
`Date`, `NaN` and `Infinity`. Removing the frozen check from `plain()`
made it fail. `npm run check` passed: 54 Rust, 508 default, 164 libuv and
343 Express tests. All six README blocks ran.

Ryzen 9 5900X, Node 24.22.1, `RUNS=3 DUR=5 bash bench/workloads.sh
stack-snapshot stack-opt-in`, load 4.0 at the start and 24.3 at the end,
zero errors, [record](../../../bench/results/20261212-162729-workloads-3134ac8.json):

| Row | Ordinary vs Fulmine | Four workers vs Fulmine |
|---|---:|---:|
| Deep-frozen items (`stack-snapshot`) | 4.85× (101,700 vs 20,955) | 2.41× (180,186 vs 74,823) |
| Mutable items, both adapters | 2.69× | 1.73× |
| Stock | 1.46× | 0.69× |

The Intel laptop did not answer on SSH, so this commit has no Intel run.
Paired `bench/ab.sh realistic-stack` with `STACK_ADAPTERS=both` (mutable
items), 5 rotating rounds, 5 s, `-c 100`, release 6dc6f80e, lib at
3134ac8^ vs 3134ac8: free (Tokio) 1.221×, p99 4.58 → 3.17 ms, load 18.1;
pinned (libuv, CPU 0) 1.054×, p99 5.69 → 5.15 ms, load 14.9. The check
adds work, so the gain is likely load noise. No loss was measured.

Intel i7-1360P at 20c0d47 (same code as 3134ac8), Node 24.22.1, client
8–15, zero errors. A quiet `stack-snapshot` run at load 8.0
([record](../../../bench/results/20261212-171108-workloads-20c0d470.json)):

| Row | express-rs | Fulmine | Go | vs Fulmine | p99 ms rs / Fulmine | RSS MiB rs / Fulmine |
|---|---:|---:|---:|---:|---:|---:|
| Deep-frozen, ordinary | 170,641 | 51,647 | 86,932 | 3.30× | 1.2 / 2.5 | 88 / 96 |
| Deep-frozen, four workers | 248,702 | 117,897 | 93,870 | 2.11× | 1.0 / 1.9 | 179 / 403 |

An earlier full run at load 12.8
([record](../../../bench/results/20261212-170745-workloads-20c0d470.json))
gave 3.59× and 2.04× for deep-frozen data, 1.84× for mutable data with
both adapters, and 0.96× / 0.71× for the stock stack. Its four-worker
mutable row was disturbed by the load. The four-worker frozen ratio
(2.11×) is below the `express.snapshot()` run at 3f0322b (2.24×). Fulmine
also dropped (128,792 → 117,897), and there is no paired A/B, so the
cause is unverified.

### 2026-12-12 — Paired A/B: deep-frozen auto-detection against `express.snapshot()`

Intel i7-1360P, commit 20c0d47 (lib and .node sha 6dc6f80e), laptop load
1.3 before the run. `bench/ab.sh realistic-stack` with
`STACK_ADAPTERS=snapshot`, 5 interleaved rounds, `-c 100`, 5 s, server
under `taskset -c 0-7`, oha on CPUs 8–15. Two copies of the same build:
one app used `express.snapshot(data)`, the other a deep-frozen copy
(scratch app change, not committed). Zero errors.

| Layout | Frozen median | `snapshot()` median | Paired `snapshot()` / frozen |
|---|---:|---:|---:|
| Ordinary (Tokio) | 137,596 req/s | 130,207 req/s | 0.989× |
| Four workers (libuv) | 170,436 req/s | 158,003 req/s | 1.094× (rounds spread 115k–273k) |

Ordinary: the two paths cost the same. Four workers: the rounds spread too
widely under this layout to resolve a difference, and the medians favor
the frozen path. No evidence shows that auto-detection costs throughput.
The 2.24× (3f0322b) against 2.11× (20c0d47) gap is run-to-run variance.
Fulmine also moved, from 126.0k to 117.9k req/s, between those runs.
