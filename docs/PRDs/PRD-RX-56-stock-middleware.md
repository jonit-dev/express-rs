# PRD-RX-56 — Stock cookie-parser and Morgan

**Status:** IN PROGRESS · 2026-12-12
**Priority:** P1 · [PR #2](https://github.com/jonit-dev/express-rs/pull/2) · perf/rx54-pipeline
**Complexity:** 4 → HIGH. Risk override for cookie integrity, log delivery and two independent release boundaries.

## Context

An unchanged application must get the same dispatch as the two RX-55
adapters without changing imports, build steps, options or middleware order.
[RX-54](PRD-RX-54-compiled-native-middleware-pipeline.md#2026-12-12--stock-realistic-stack-profile-no-express-rs-hot-spot-left)
shows that both stages must qualify together. Keep mutable data live and
serialize a fresh payload on every request. Measure stock separately.

## Decisions

2026-12-12 — João picked upstream metadata before implementation.
Keep cookie-parser 1.4.7 and Morgan 1.12.1 on the normal path. No loader
hooks, dependency edits, configuration inference or listen-time requests.

| Rating | Approach | Evidence |
|---|---|---|
| 5/5 | Package-owned metadata | Each factory knows the exact configuration and can decline unsupported cases. Both need releases. |
| 3/5 | Optimize around both JS calls | Preserves callbacks but keeps their per-request work. No evidence of adapter parity. |
| 1/5 | Cached identity | [Node caches exports](https://nodejs.org/api/modules.html#caching). The exports are factories. Created functions have distinct identities, identical source across options and only length, name and prototype as own keys. |
| 1/5 | Learn from requests | With Express 5.3.0 and Node 24.22.1, two apps had matching request and response keys and first cookie maps. On a second request one decoder changed sid from next to changed and one skip callback suppressed the second log. |
| 1/5 | Ship a patch | Inert until applied. [Package manager patches](https://pnpm.io/cli/patch) change dependencies and need consumer configuration. Ineligible for stock. |

## Execution phases and acceptance criteria

### 1. Propose a contract

- [x] Local · Specify both producer APIs, admission, invalidation and fallback against the installed package sources. Verify with real factory and HTTP checks.

### 2. Verify the consumer

- [x] Local · Compare cookie maps and complete log bytes with real Express. Run the stock middleware integration test with TARGET=express, LANE=tokio and LANE=uv. Distinguish fallback from compact dispatch with pipeline counters.
- [x] Local · Pass npm run check and node scripts/compat-report.mjs on both transports (1,261 each). Run the release fairness and bridge gates for runtime changes.

### 3. Measure the unchanged application

- [x] Local · Run RUNS=3 DUR=5 bash bench/workloads.sh realistic-stack on Intel i7-1360P and Ryzen 9 5900X. Record ordinary and four-worker results in this PRD and PR #2.

## Blocked on

Upstream maintainers must release support in both packages before the unchanged
app can qualify for compact dispatch. Verify dispatch and repeat the comparison
against both adapters on those releases before closing this PRD. Keep any
prototype results separate from stock.

The follow-up release gate requires both stock and adapter configurations
to reach the same eligible route with one stream write per successful
request. Compare fresh mutable and deep-frozen payloads on both machines
in ordinary and four-worker runs. Repeat the Express byte comparisons,
both compatibility runs, `npm run check`, `bench/gate.sh` and
`test/gc/loop-fairness.test.mjs` on both transports before claiming parity.

## Upstream proposals

Both packages declare Node >= 0.8.0. The sketches below are pseudocode.
Use ES5 syntax and feature-detect Symbol.for and the required weak
collection in each project. On older engines omit the lookup and all
registration work. Keep each ordinary middleware function unchanged.

### cookie-parser · Identify default unsigned middleware by instance

Would you accept a read-only predicate for a framework to recognize the
exact middleware returned by a zero-argument factory call? A framework can
parse simple unsigned pairs using an equivalent HTTP implementation. It
must keep the original middleware for everything else. Sampling a request
cannot distinguish a default decoder from one that changes only later inputs.

Proposed addition to [cookie-parser 1.4.7](https://github.com/expressjs/cookie-parser/blob/1.4.7/index.js#L39-L72),
with the name open to maintainers. The factory keeps a private WeakSet.
After creating the usual function, it adds that function only when
`arguments.length === 0` and returns it unchanged. The lookup exposes
neither the signing keys nor the options.

```js
const defaults = new WeakSet()
Object.defineProperty(cookieParser, Symbol.for('cookie-parser.default.v1'), {
  value: middleware => defaults.has(middleware)
})
```

An explicitly supplied secret, empty key list, decoder, options object,
wrapper, copy or another installation's instance must fail the test.
Keep the original handling of existing cookies, header edits, quotes,
escapes, special keys, JSON and signed cookies. No effect on other users.

### Morgan · Allow a guarded combined-format renderer at completion

Would you consider a way for a framework to offer preformatted combined
fields while Morgan retains the actual request, response, finish/close
hooks, token behavior and stream? A framework cannot infer the stream,
format, timing or skip callback from a returned logger. Running it during
discovery can produce an unwanted log.

Proposed addition to [Morgan 1.12.1](https://github.com/expressjs/morgan/blob/1.12.1/index.js#L88-L178).
A private WeakMap associates the exact returned logger with an alternate
entry point. Use the already captured options and the actual compiled
format. Admit only built-in combined, deferred, unbuffered, without a skip
callback. A format named combined can be user-defined. Keep token names
available by using a symbol on the exported factory.

```js
const combined = new WeakMap()
Object.defineProperty(morgan, Symbol.for('morgan.combined.v1'), {
  value: middleware => combined.get(middleware)
})
```

The entry point takes `(req, res, next, render)`. Both entry points use
the same Morgan implementation. Within the existing logRequest callback,
immediately before formatting, check the live combined tokens against
their original data descriptors, without invoking getters. Decline if
debug logging is enabled. The optional renderer returns a line without a
newline or undefined to decline.

```js
let line = render && intact() ? render(clfdate(new Date())) : undefined
if (line === undefined) line = formatLine(morgan, req, res)
```

Leave the existing null check, debug handling, object mode, newline and
write in Morgan. No stream exposure or duplicate callbacks. A handler
can replace a token, even after request admission, and the new token must
see the real request and response. A check at registration or route entry
alone loses that behavior.

## Integration ledger

| Consumer | Boundary and fallback |
|---|---|
| Unchanged app using both npm factories | Existing app.use and listen path in lib/express.js. No package or loader changes. Missing support in either package keeps the normal chain. |
| Future express-rs integration | lib/native.js stackRoute and lib/access.js currently admit only known adapters. Require explicit support from both producers and preserve layer, handler, header, observer and lifecycle checks. |
| Completion | The existing compact frame omits the full request and response. Before enabling stock dispatch, preserve a real completion fallback for token changes, aborts, errors and stream context without replaying the handler. |

## Evidence · 2026-12-12

### Isolated design checks

Used separate source copies matching the upstream index.js blobs
`dd6d479` and `86f8955`. No installed dependency was edited.
The predicates were missing before the experiment. The prototype rejected
configured cookies, other installations, skip, immediate, tiny and a
redefined combined format. Discovery made zero writes.

A first prototype selected compact dispatch twice on Tokio and twice on
libuv. Duplicate cookies matched Express. A malformed escape and a token
replaced between requests took the normal path. **Rejected** after a token
change inside a handler logged /items/7 instead of /inside. A versioned
options symbol alone is insufficient.

The revised completion experiment used the real HTTP objects. Four
successive replies and lines per transport matched Express for rendering,
renderer decline, an in-handler token change and a subsequent request.
The token read both the parsed cookie and response status. Only the first
two requests called the renderer. This proves the fallback design on the
normal lifecycle. It does not prove a safe compact implementation or a
speedup. Keep speculative package APIs out of the published runtime.

### Current releases

`test/integration/stock-middleware.test.mjs` passed 3/3 on real Express
5.3.0, Tokio and libuv. Tests compare response buffers containing the
cookie maps and full log buffers, including escapes and newlines. Freeze
the date after listen. Removing the final newline in an isolated negative
control failed both initial comparisons. Changing the cookie bytes in a
separate control also failed both. Signed key rotation, tampering,
custom decoding, skip and a same-request token replacement are covered.

`node scripts/compat-report.mjs` passed 1,261/1,261 on each transport,
zero skipped files and zero pending tests. Used a non-hidden release copy
for the download fixtures, as in RX-55. No vendored edits.

The unpinned `npm run check` passed lint, rustfmt, clippy, 54 Rust tests,
511 default, 164 libuv and 346 Express tests. Skips were 10, 1 and 171
in the three Node suites. Earlier runs with restricted CPU affinity
(4–9, 4–11 and 8–9) failed the Brotli latency test in
`test/native/offload.test.mjs`. It passed alone on 4–9 and unpinned.
No test threshold changed. `npm run build` restored the identical release
binary. This phase changes tests and proposals only. The runtime load
gates remain required when integrating future releases.

### Stock throughput at 676a7d8

[Results on PR #2](https://github.com/jonit-dev/express-rs/pull/2#issuecomment-7659678835)

Node 24.22.1, release SHA-256 prefix 6dc6f80e, auto lane, cookie-parser
1.4.7, Morgan 1.12.1, Fulmine 5.34.4. Ran
`PORT=3956 RUNS=3 DUR=5 bash bench/workloads.sh realistic-stack`.
Median of three interleaved `oha 1.17.0` runs per target on the same host,
`-c 100 -z 5s -w` after `-c 50 -z 2s`, cookie sid=abc, origin
https://app.example, GET /api/items/7. Ordinary unpinned. Four workers
on Intel 0/2/4/6 with client 8–15 and Ryzen 0–3 with client 4–7.
Every request parses the route parameter and serializes the live items
with an incremented counter. Zero reported HTTP or socket errors.

| CPU and layout | express-rs req/s | Fulmine req/s | vs Fulmine | p99 ms (rs / Fulmine) |
|---|---:|---:|---:|---:|
| i7-1360P ordinary | 47,525 | 52,753 | 0.90× | 4.07 / 2.22 |
| i7-1360P four workers | 91,783 | 127,394 | 0.72× | 4.71 / 1.68 |
| Ryzen 9 5900X ordinary | 32,172 | 24,991 | 1.29× | 5.53 / 6.92 |
| Ryzen 9 5900X four workers | 59,412 | 94,974 | 0.63× | 4.04 / 2.59 |

Intel load 5.60 → 6.51, package 81 → 74 °C. Ryzen load 9.24 → 10.76.
Both machines missed the script's 2× raw throughput threshold. These are
baseline measurements. Adapter parity remains open. No prototype or
opt-in result is counted as stock.
