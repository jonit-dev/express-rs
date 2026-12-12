# PRD-RX-56 — Stock cookie-parser and Morgan

**Status:** DONE · Optional local patch · 2026-12-12
**Priority:** P1 · [PR #2](https://github.com/jonit-dev/express-rs/pull/2) · perf/rx54-pipeline
**Complexity:** 4 → HIGH. Risk override for cookie integrity, log delivery and two independent release boundaries.

## Context

Keep the application imports, middleware order and options unchanged.
[RX-54](../PRD-RX-54-compiled-native-middleware-pipeline.md) found that both
stages must qualify together. Measure unmodified packages separately from
the [optional patch](../../../patches/stock-middleware.patch). The latter
changes installed dependencies and must be reapplied after installation.

## Decisions

2026-12-12 — João chose package-owned metadata and then requested a local
patch instead of upstream submissions. The merged source supports both
configurations. No install scripts, loader hooks, synthetic requests or
dependency updates. The installed releases alone retain ordinary dispatch.
No upstream proposals were sent.

The original ranking considered unmodified npm packages. A patch is
acceptable for this explicitly requested local configuration.

| Rating | Approach | Evidence |
|---|---|---|
| 5/5 | Package-owned metadata | Each factory knows the exact configuration and can decline unsupported cases. Both need releases. |
| 3/5 | Optimize around both JS calls | Preserves callbacks but keeps their per-request work. No evidence of adapter parity. |
| 1/5 | Cached identity | [Node caches exports](https://nodejs.org/api/modules.html#caching). The exports are factories. Created functions have distinct identities, identical source across options and only length, name and prototype as own keys. |
| 1/5 | Learn from requests | With Express 5.3.0 and Node 24.22.1, two apps had matching request and response keys and first cookie maps. On a second request one decoder changed sid from next to changed and one skip callback suppressed the second log. |
| 1/5 | Ship a patch | Inert until applied. [Package manager patches](https://pnpm.io/cli/patch) change dependencies and need consumer configuration. Ineligible for stock. |

## Execution phases and acceptance criteria

- [x] Compare alternatives and confirm the owner's choice before implementation.
- [x] Add explicit factory metadata and a guarded consumer. Verify with and without the patch.
- [x] Compare log and cookie bytes against Express, including signed and custom cases.
- [x] Run both compatibility suites, the runtime gates and the two-machine comparison.

## Integration

The zero-argument cookie-parser factory tracks parsers in a WeakSet.
Morgan associates unbuffered combined loggers with a private WeakMap.
Neither exposes secrets or raw options. Only look up already loaded
factories. Missing or mismatched identities keep the original middleware.
Secrets, custom decoding, unsupported inputs, immediate output, skip,
buffering and custom formats keep the normal path.

Validate tokens before dispatch and check them again at completion.
The first implementation logged a stale URL when toJSON scheduled a
token change. A second tick could also replace that token before a
resumed response finished. Preserve the tokens from the original finish
and resume with the real request and the handler result. This applies to
the opt-in adapter too. Reject getters, proxies and custom serializers
before encoding a frozen snapshot. Avoid re-running a mutable serializer
on a marker collision or token change.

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

### Initial baseline on unmodified packages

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
binary. That phase changed tests and design notes only. The runtime load
gates for the subsequent integration are below.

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
baseline measurements. No opt-in result is counted as stock.

### Shared completion check on 4babad5

The adapter regression test failed against the first patch on both
transports and passed against Express. It now passes on all three.
The stock, native middleware, snapshot and pipeline suites passed
66/66 on each native transport. Real Express passed 65 with one
native-only skip. Both compatibility runs passed 1,261/1,261, with
zero skipped files and zero pending tests. Loop fairness passed on
both transports. Each of eight package combinations across two lanes
produced the requested cookies and one log. Only two confirmed
providers enabled compact dispatch.

Ran a separate Express 5.3.0 process with untouched cookie-parser 1.4.7
and Morgan 1.12.1. Per lane, all 60 body and ETag pairs and 59 complete
log lines matched byte-for-byte with a fixed clock. The ten cases
covered live and frozen values, signed key rotation, a decoder, token
and format overrides, immediate and skipped output, and synchronous
and deferred token changes from serialization.

The applied file passed npm run check. Lint, rustfmt, clippy and 54
Rust tests passed. Node passed 515 default, 164 libuv and 350 real
Express tests, with 10, 1 and 171 skips respectively.

#### Measurements

Node 24.22.1, oha 1.17.0, auto lane. Both tables give median requests/s
from three runs at `-c 100 -z 5s -w` after `-c 50 -z 2s`, with the same
headers, CPU affinity and URL as the stock results. Every request reads
the ID, increments a counter, parses cookies and serializes a new body.
Each logger receives a stream. The release binary prefix was 60b2677a.
The independent control used the unmodified lib, npm packages and binary
6dc6f80e from 4babad5.

Rotated the three configurations each run so each appeared first once.
The live rows used bench/workloads-app.mjs realistic-stack. For the frozen
rows a disposable copy used the existing deepFreeze(structuredClone(data))
initialization for all three configurations. This separated the choice
of adapter from the choice of data. No response bytes were cached.

| CPU | Data | Layout | Patched imports | Patched adapters | Original adapters |
|---|---|---|---:|---:|---:|
| Ryzen 9 5900X | Live | Ordinary | 52,705 | 53,654 | 52,491 |
| Ryzen 9 5900X | Live | Four workers | 135,480 | 140,030 | 133,691 |
| Ryzen 9 5900X | Frozen | Ordinary | 147,316 | 148,236 | 145,977 |
| Ryzen 9 5900X | Frozen | Four workers | 209,054 | 186,014 | 191,285 |
| Intel i7-1360P | Live | Ordinary | 73,944 | 74,546 | 76,141 |
| Intel i7-1360P | Live | Four workers | 171,721 | 170,176 | 177,086 |
| Intel i7-1360P | Frozen | Ordinary | 155,780 | 157,540 | 167,233 |
| Intel i7-1360P | Frozen | Four workers | 252,483 | — | 263,112 |

Ryzen load 13.77 to 15.19. Intel started at load 3.01, package 87 °C.
The Intel connection ended during the frozen run. The original and
patched-import samples were complete. The last frozen four-worker
adapter sample was missing, so its median is omitted. Each reported
configuration had three error-free runs. Run-to-run variation was
substantial on Ryzen. The original adapters led by 3–7% on Intel.
The comparison supports shared dispatch, not exact throughput parity.

The patched application measured by bench/workloads.sh realistic-stack on Ryzen 9 5900X
with the same flags reached 59,741 vs 24,676 req/s ordinary and 133,808
vs 85,990 req/s with four workers against Fulmine. Zero reported errors.
The earlier Intel i7-1360P run of the local patch with the same flags
measured 71,775 vs 48,156 and 167,266 vs 124,439 req/s respectively.
It predates the shared completion fix. The two-machine comparison above
used the shared completion implementation before removing its unused
immediate branch and enabling late-token recovery for unpatched adapters.

The Ryzen 9 5900X bridge gate passed all checks with three runs of
oha -c 500 -z 30s -w, zero HTTP or socket errors and 0.4% RSS drift.
Final integration also passed both compatibility and fairness suites
with and without the package patch. An unrelated libuv multipart upload
closed early once during npm run check. Three isolated repeats passed.
All six README examples passed. CI runs the patched suites separately
on Linux x64 and reverses the dependency changes after the tests.
