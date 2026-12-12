# PRD-RX-55 — Opt-in native cookies and access logging

**Status:** NOT STARTED
**Priority:** P1 — remove measured cookie and logging costs on mixed routes
**Complexity:** 6 → HIGH. Risk override for cookie integrity, log escaping and disconnect semantics.
**Owner:** Agent
**Depends on:** RX-54 profiling and safe continuation contract
**Parent:** [Beat Go on JS routes](EPIC-beat-go-js-routes.md)

## Context

[RX-54](PRD-RX-54-compiled-native-middleware-pipeline.md) retains arbitrary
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
**Status:** NOT STARTED

- [ ] Run the installed cookie-parser and Morgan against real Express and capture observable behavior in assertions. Add `test/integration/native-middleware.test.mjs` with a recording stream, request counters, a route reading cookies and a route ignoring them. Run `TARGET=express node --test test/integration/native-middleware.test.mjs` and reproduce the missing adapter behavior on express-rs.

#### Phase 2 — Implement measured adapters independently
**Status:** NOT STARTED

- [ ] Default unsigned cookies match the oracle for existing req.cookies, req.secret, req.signedCookies, missing and duplicate fields, malformed escapes, quoted and JSON cookies, and special property names. Signed cookies, secret rotation and custom decoders use the package unchanged. Verify against the phase 1 suite on each lane.
- [ ] Combined logging emits exactly the reference lines for success, HEAD, 304, errors, streaming, early disconnect and aborted uploads. Assert order and count, status, byte length, escaped user fields, address, URL and final newline. Control the clock or normalize only the timestamp. Verify with the same suite on each lane.
- [ ] Unsupported formats, tokens, skip callbacks, immediate mode and non-native listeners retain npm behavior. Verify callback counts, thrown errors, interleaved requests, slow streams, ALS and close ordering. Keep HTTP/2 on a verified path. Run the same suite and the existing HTTP/2 tests.

Use `LANE=tokio` and `LANE=uv` with
`node --test test/integration/native-middleware.test.mjs`.
Prove adapter selection independently of response parity using test-only
counters. Do not execute arbitrary JS during listen-time detection.

#### Phase 3 — Measure end-to-end
**Status:** NOT STARTED

- [ ] A consumer can import the factories and run the example from the packaged JS and types. Extend `test/types/native.ts` and run `node --test test/integration/types.test.mjs` plus a consumer smoke test against the tarball from `npm pack`. Keep generated bindings untouched.
- [ ] Measure stock, cookies only, logging only and both under identical load. Use separate, explicitly named opt-in rows. Check the same bodies, counter sequence, headers and recorded log writes before measuring. Demonstrate a repeatable benefit for each retained adapter on both hosts.

## Acceptance criteria

- [ ] The combined opt-in route reaches ≥2× Fulmine raw throughput with zero errors on both ordinary and equal-core worker comparisons. Report distance to Go, matched-load p99, RSS and CPU per request using the [RX-54 measurement protocol](PRD-RX-54-compiled-native-middleware-pipeline.md#measurement-and-release-gates). Keep the unchanged realistic-stack row visible alongside it.
- [ ] Pass RX-54's compatibility, fairness, bridge, regression and repository gates. Verify the dashboard labels opt-in and drop-in rows separately. No opt-in measurement may satisfy a drop-in criterion.

## Decisions

2026-12-11 — Public names are proposals for implementation review. Preserve
the installed packages' behavior for cases outside the supported subset.
Do not add a package pin without a dated decision. Keep validation under
[RX-30](PRD-RX-30-native-json-body-validation.md). No response cache,
silent log dropping, automatic npm replacement or change to worker defaults.
