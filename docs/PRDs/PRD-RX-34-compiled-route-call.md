# PRD-RX-34 — Compiled route call: a short stack view for large route tables

**Status:** DONE (2026-12-10)
**Priority:** P1 — `routes-1000` is 0.51x `fulmine.js` (33.7k vs 66.0k req/s) while `hello` is 56.7k: 1,000 routes cost express-rs 40% of its throughput.
**Complexity:** 4 (LOW-MEDIUM) — JS only (`lib/prematch.js`), one new test file, exact Express semantics to keep.
**Owner:** Agent (lane `routecall`)
**Depends on:** PRD-RX-15 (route pre-match trie).

## Context

RX-15 made `Layer.match` cheap: a segment trie answers `false` for every layer that cannot match, with no regexp. The loop in `router/index.js` (`while (!match && idx < stack.length)`) still turns 1,000 times per request on a 1,000-route table: a try/catch, `layer.match`, `layer.route` and `idx++` per layer. A CPU profile (2026-12-10 probe, `--cpu-prof`) shows 81.5% of the router's self time in that loop. The loop costs about +12 us per request on the V8 thread over `hello`. The 1,000 layer objects are also cold in cache between requests.

## Solution

An indexed router (`MIN_ROUTES` simple routes or more) gets its own `handle`. Per request it runs Express's own `Router.prototype.handle` on a view: `Object.create(router)` with an own `stack` array that holds

- the trie candidates for this path (the simple route layers that could match), and
- every layer the trie does not model (`app.use` middleware, mounted routers, error handlers, regex, splat, optional and array paths),

in registration order. Express's code still does everything else: `match()`, params, `app.param`, `mergeParams`, `req.route`, `next('route')`, `next('router')`, HEAD fallback, the OPTIONS responder, 404, the `sync > 100` guard.

A `Guard` object sits before each view layer and after the last one (and after a rewind, so a route added later is seen). It answers `false` from `match()` while the path and the stack length are the ones the view was built for. When a handler rewrote `req.url` or added a route, the guard swaps the rest of the view for the real stack, from the real index after the previous view layer. The walk then goes on exactly as in Express, with every later layer tested.

Why dropping the non-candidates is exact: a dropped layer answers `false` from `match()` for this path (the trie result is a superset), so Express would skip it. The OPTIONS responder reads only layers that match.

Rule 3: the trie runs on every request on the real path. There is no per-URL cache. Each indexed router recomputes the candidates in `handle`, so the one-entry `lastPath` memo only serves the layers of the same request.

Fallback to the plain walk (Express's own method from the router prototype): the stack length or the last layer differs from the index, a view layer is not the stack layer at its index, the path is not parseable, or the trie cannot tell (a non-printable path).

Threshold: the view costs about 2 us per request and the plain walk about 12 ns per layer, so the view starts at `MIN_VIEW = 128` simple routes. A first version with the RX-15 threshold (8 routes) cost +1.3 us on an 8-route table and +1.4 us on 20 routes (micro, 3 alternating pairs each); the two break even near 100 routes.

## Non-Goals

- Matching in Rust (the JS trie costs about 1 us; a Rust call adds a registration FFI and an id crossing).
- Routers under `MIN_ROUTES` simple routes (`hello`): no change.
- A per-URL or per-method result cache.

## Acceptance Criteria

- [x] AC-1 [local]: parity tests, express-rs and real Express give the same answers for: params, `req.route`, HEAD, OPTIONS `Allow`, 404; registration order across `use`, routes and routers; `next()`, `next('route')`, `next('router')`; `app.param` and `router.param`; mounted routers, `mergeParams`, `baseUrl`, `originalUrl`; `app.all`, regex, splat, optional and array paths; case sensitive and strict routing; errors reaching a 4-arity handler and routes skipped while an error is pending; `req.url` rewrites (before the route, after the route, to a later route, to an earlier route, same path with a new query, inside a mount); routes added after `listen()` and during a request; interleaved requests on one router. proof: `node --test test/integration/route-call.test.mjs` and `TARGET=express node --test test/integration/route-call.test.mjs`. Evidence: 15 parity tests + 1 structural test: express-rs Tokio lane 16 pass, `LANE=uv` 16 pass, `TARGET=express` 15 pass + 1 skipped (the structural test). Mutation check: with the guard rewind disabled, the rewrite, added-route and interleaved tests fail.
- [x] AC-2 [local]: 1,000 routes cost at most 12 `layer.match` calls per request (988 before). proof: the last test in the same file. Evidence: red before the change (`988 layer.match calls for one request`), green after.
- [x] AC-3 [local]: no regression. Evidence: `npm test` (Tokio lane 302 pass / 0 fail, `TARGET=express` run, `npm run test:uv`) all green on the release build; vendored Express compat suite from a plain-path copy 1259/1261. Stress run: the same compat suite with `MIN_ROUTES = 1` and `MIN_VIEW = 1` (the view on every router, including the ones of the Express tests) also 1259/1261, and `routing`, `middleware`, `errors`, `route-call`, `prematch`, `async-context` integration tests 31/31 in that mode. `npm run check`: see Evidence.
- [x] AC-4 [bench]: routes-1000 CPU per request lower, `hello` unchanged. Evidence: below. The host is overloaded (load 40 to 110 on 24 threads), so every absolute number is inflated 5 to 10x against a quiet host; only same-round pairs count.

## Evidence

Host: Ryzen 9 5900X (24 threads), Node v24.22.1, release `.node`, base = main `22ddc50`, new = this branch. Host load 40 to 113 (other lanes), CPU pressure `some` 65%. All runs under the bench lock, base and new alternated each round.

| Check | base | new | pairs lower | median change |
|---|---|---|---|---|
| `router.handle` on a fake req, 1,000 routes, trie on (`micro.cjs`, us per call, 6 pairs) | 14.0, 11.4, 14.3, 15.3, 15.3, 12.7 | 2.3, 3.1, 2.7, 2.7, 3.0, 2.2 | 6 of 6 | -80% |
| in-process `app.inject`, routes-1000, `res.json`, whole request CPU (us per request, 6 pairs, 15,000 requests) | 178.9, 154.0, 152.5, 157.2, 156.3, 137.3 | 173.3, 133.3, 136.3, 139.8, 133.8, 135.5 | 6 of 6 | -11% (about -17 us) |
| server, routes-1000, `oha -c 50 -n 20000`, main-thread CPU us per request (6 pairs) | 159.5, 167.0, 171.0, 165.0, 177.5, 143.5 | 141.5, 134.0, 174.5, 170.5, 162.5, 133.0 | 4 of 6 | -7% |
| server, routes-1000, all-thread CPU us per request (6 pairs) | 207.0, 214.5, 233.0, 219.0, 247.0, 203.0 | 196.0, 168.5, 245.5, 239.5, 229.5, 196.0 | 4 of 6 | -5% |
| server, hello (same code path: under `MIN_VIEW`), main-thread CPU us per request (6 pairs) | 149.5, 122.5, 175.0, 133.0, 135.5, 137.0 | 168.0, 135.0, 143.5, 135.0, 125.0, 120.5 | 3 of 6 | noise (about +-12%) |
| small tables, micro us per call, 3 pairs each: 8 routes / 20 routes (first version, view from 8 routes) | 1.6, 1.5, 1.8 / 1.1 | 3.1, 2.7, 3.0 / 2.4 | 0 of 3 | +1.3 us: caused `MIN_VIEW` |

- Reading: the router walk saves 10 to 12 us per request, as the probe measured. In the TCP runs the host load adds 100+ us of contention to every request in both builds, so a 10 us saving is a 5 to 8% step inside +-12% noise (the `hello` control, identical code, moves by the same amount). The in-process and micro runs have no network and show the step in 6 of 6 pairs. Express on the same host: routes-1000 408 and 450 us per request all-thread (2 runs), `hello` 229 and 212 us.
- RPS is not evidence on this host (routes-1000 base 849 to 6,692 req/s across rounds). Official quiet-host estimate from the probe: 33.7k req/s with +12 us of router walk over hello, hello at 56.7k: removing 10 us of 30 us gives about 48 to 52k req/s (0.73 to 0.79x `fulmine.js`). Not measured on a quiet host: the coordinator's sweep confirms it.
- Reproduction: snapshots of `lib/` + the release `.node` for base and new; `bench/workloads-app.mjs routes-1000` and `hello` with `EXPRESS_RS_DIR=<snapshot>`; CPU from `/proc/<pid>/stat` (utime + stime) before and after a fixed `oha -n`.

## Decisions

- 2026-12-10: JS only, in `lib/prematch.js`. The probe measured the router loop, not matching, as the cost; the trie already answers in about 1 us.
- 2026-12-10: view stack plus guards, not a copy of `Router.prototype.handle`. Express keeps running its own code, so a `router` bump cannot drift from a copy.
- 2026-12-10: guards instead of wrapping `next()` in each layer. The first `match()` call after every `next()` is on the guard that follows the previous layer, so one cheap check there sees every rewrite, mount restore and added route, whichever layer called `next()`.
- 2026-12-10: `MIN_VIEW = 128`, measured (see Solution). OPTIONS is not special-cased: a dropped layer does not match the path, so the responder would not read its methods (test: `Allow: GET, HEAD, POST`).
- 2026-12-10: the `lastPath` one-entry memo of RX-15 no longer survives between requests on an indexed router (the view recomputes the candidates each request); only a router below `MIN_VIEW` keeps the old behavior. It is not a response cache: it holds the trie answer of the request in flight.
- 2026-12-10: review gate (Opus 5.5 xhigh, `.afk/review-routecall.txt`), round 1: FIX. D1 (a splice plus `app.use` keeps the stack length: stale view) fixed by checking the last layer and the identity of every view layer, and by re-indexing the top-level router when its last layer changes. D2 (a route added after a rewind was missed) fixed by a guard after the rewound tail. D3 (a layer shared by two stacks) falls back through the identity check. Red-green tests: `a layer replaced in place` and `a route added after a req.url rewrite` fail on the first commit, pass now. Lock-in tests for the bad `%` escape (400) and a nested router that grows mid-request. Known limit (D1b): a layer swapped in place for a layer the trie drops for this path (`stack[i] = layer`, same length, same last layer) is not detected; Express has no API for it and RX-15 (layers added later stay unpatched) had the same blind spot for `layer.match`.
- 2026-12-10: `ix.handle` is read from the router prototype on each call (not copied at index time), so an APM patch of `Router.prototype.handle` after the first request still applies.
- 2026-12-10: review gate round 2 (Opus 5.5 xhigh): PROCEED. No blocking defect; D1 to D3 confirmed fixed, the guard added after a rewind cannot loop. Verdict files: `.afk/review-routecall-r1.txt` (FIX) and `.afk/review-routecall.txt` (PROCEED). Open nits, not blocking: a router re-indexed below `MIN_VIEW` keeps `viewHandle` (safe: the length and last-layer checks fall back); a nested router stays on the plain walk after a hot reload until the top-level stack changes (speed only); `index()` replaces a `handle` the user set on the router instance itself.
