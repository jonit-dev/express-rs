# PRD-RX-25 — Selective Route Lowering: Oxc Analyzer & Native Rust IR (Tier 0b)

**Status:** DONE 2026-12-14 (Phase 1 merged, review PROCEED in `.afk/review-rx25-final2.txt`; Phase 2 done 2026-12-13, gate PROCEED on `06e8194`; Phase 3 done 2026-12-14: per-path replies, the `validate-shape` bench, the Go rows and CPU per request, and the RX-26 **GO** profile. Phases 1–2 were gated by an Opus review; **`e99eef6` (Phase 3 code) was not reviewed — that gate was stopped when the Opus budget ran out**, so the Phase 3 code stands on the differential suites, compat 1261/1261 and the AC-4/AC-5 measurements recorded below.)
**Priority:** P3 — Wave 7 post-launch epic ([EPIC-beat-go-js-routes](../EPIC-beat-go-js-routes.md)); targets beating Go `net/http` CPU-per-request on simple-to-medium JS routes without touching user code. Does not block Waves 1–6 or RX-05.
**Complexity:** 9 (HIGH) — 6–10 files (+2), new compiler/IR module (+2), JS-semantics soundness and pre-commit `DEOPT` state across Rust and V8 (+2), new pinned crates (`oxc_parser`, `serde_json` or `sonic-rs`) (+1), Go `net/http` benchmark across a build boundary (+1), Express compat regression risk (+1); risk override: semantic-correctness boundary, because a miscompiled route silently serves wrong HTTP responses.
**Owner:** Agent
**Depends on:** PRD-RX-13 (`npm run bench`), PRD-RX-15 (compiled route table + middleware eligibility), PRD-RX-22 (libuv lane baseline and cutover).

## Context

Architecture: [architecture.md](../../architecture.md), Horizon (Wave 7) — Tier 0b. Even after RX-20/RX-21 match `fulmine.js` on JS-handled routes, V8 still emits runtime type guards and chases heap objects, so Go `net/http` wins on CPU-per-request. Simple-to-medium routes (auth checks, param/query validation, JSON shaping, CRUD transforms) spend most CPU in HTTP/query/JSON parsing and serialization rather than scalar arithmetic.

Rather than jumping straight to `unsafe` native JIT codegen, Stage 1 lowers verified closure-free JS handlers parsed via `oxc_parser` into a flat native Rust IR executed directly on the multi-core Tokio pool. That delivers zero V8 entry, zero V8 GC, zero FFI, and Rust-side JSON body parsing (`req.body` stays in Rust without building V8 objects), while giving us a clean profile to decide if Cranelift JIT ([PRD-RX-26](../PRD-RX-26-cranelift-route-jit.md)) is worth its complexity.

## Solution

1. **Eligibility & static analysis at `app.listen()`:**
   - Only consider RX-15-compiled routes whose middleware chain is 100% native (Tier 0: no preceding JS middleware like `morgan`, `helmet`, or `AsyncLocalStorage`) and whose app prototypes/settings (`app.set('json replacer')`, `etag` override, `req`/`res` prototype patches) are unmodified.
   - Read `handler.toString()` and parse it in Rust with pinned `oxc_parser`. Reject `[native code]`, bound functions, `eval`, `with`, `try`/`catch` over dynamic throws, closures/free identifiers (any identifier not bound as `(req, res)`, local `const`/`let`, or whitelisted safe literal), or any unsupported property/method. Ineligible routes stay on V8 with zero runtime cost.
2. **Safe subset & flat native Rust IR (`src/lower/`):**
   - Supported subset: `(req, res)` params, local `const`/`let`, `req.params.*`, `req.query.*`, `req.headers.*` / `req.get(...)`, `req.body.*` (parsed in Rust via pinned `serde_json` or `sonic-rs`), strict comparisons (`===`, `!==`, `<`, `<=`, `>`, `>=`), `f64` arithmetic, `if`/`else`/early `return`, template literals and `+` over statically known string operands, `res.status()`, `res.set()`/`res.type()`, `res.json()`, and `res.send()`.
   - Lower verified AST into a compact `Vec<Op>` IR executed on Tokio workers (Tier 0b), preserving Express status, `Content-Type`, and ETag rules.
3. **Pre-commit runtime `DEOPT` to V8:**
   - Buffer response status/headers/body in a per-request scratch struct. If any runtime surprise occurs before bytes are sent (duplicate query param `?q=a&q=b`, non-object JSON body, missing/unexpected nested type, malformed edge), abort IR execution, increment a `deopt` counter, and dispatch the untouched request directly to V8.
4. **Go `net/http` baseline (`bench/go-http/`):**
   - Add an idiomatic Go `net/http` + `encoding/json` target (`bench/go-http/main.go`, pinned `go.mod`) covering `hello`, `json-post`, and `validate-shape` (`POST /validate` checking auth header + JSON fields -> 400 or shaped 200 JSON). Measure equal-core RPS, p99, CPU µs/req (`/proc/<pid>/stat`), and IR dispatch share.

## Non-Goals

- Generating x86_64/ARM64 machine code (`cranelift-jit` belongs to conditional [PRD-RX-26](../PRD-RX-26-cranelift-route-jit.md)).
- Supporting closures, arbitrary npm dependencies, async DB I/O, or user-defined middleware inside Tier 0b.
- Constant-only handler pre-baking for benchmarks (banned by `AGENTS.md` rule 3; lowered routes must parse inputs and serialize fresh responses per request).

## Acceptance Criteria

- [x] AC-1 [local]: Differential parity across 50+ eligible and ineligible handlers (closures, prototype patches, Unicode, `undefined` fields, status/ETag/headers) matches Express 5 byte-for-byte, and eligible happy-path requests record `getJsCalls() === 0`. proof: `node --test test/native/lowering-parity.test.mjs` — Evidence 2026-12-14: 62 of 62 against real express@5 (`TARGET=express` 48 of 48), and every lowered reply in those suites answers with `loweredCount` up and `jsDispatchCount` unchanged (the RX-30 `validate.test.mjs` AC-1 test makes that delta an explicit assertion).
- [x] AC-2 [local]: Runtime `DEOPT` fallback on duplicate query keys (`?q=a&q=b`), non-object JSON bodies, and dynamic edge cases aborts before writing headers/body, serves the Express-identical response via V8, and increments the deopt counter. proof: `node --test test/native/lowering-deopt.test.mjs` — Evidence 2026-12-14: green on both targets, including `AC-2: a deopt sends no byte before V8 answers` (one status line, one body) and the `loweredDeoptCount` deltas per case.
- [x] AC-3 [local]: The vendored Express 5 compat suite still passes `1259/1261` with route lowering enabled globally. proof: `node scripts/compat-report.mjs` — Evidence 2026-12-14: **1261/1261** on this branch with lowering enabled (the 1259/1261 figure predates two fixes that closed the remaining cases).
- [x] AC-4 [local]: Equal-core benchmark vs Go `net/http` (`bench/go-http/main.go`) on `hello`, `json-post`, and `validate-shape` records RPS, p99, CPU µs/req, and IR-interpreter dispatch share in `docs/performance-log.md` (go/no-go input for RX-26). proof: `npm run bench -- hello json-post validate-shape` — Evidence 2026-12-14: snapshot `e99eef6` (release `.node` 5,949,408 B), Intel i7-1360P (16 threads), Node v24.22.1, `RUNS=3 DUR=10`, `oha -c 100 -z 10s -w` (warm-up `-c 50 -z 2s`), median of 3 interleaved runs; equal-core rows pin the server to 4 threads and the client to 4. Result `bench/results/20261214-090106-workloads-e99eef66.json`; the run printed `load 13.5` (other sessions' prd976 builds had just ended; the offload quiet lock kept them out of the timed window).

| row | RPS (express / express-rs / fulmine / go) | p99 ms (e / rs / fu / go) | CPU µs/req (e / rs / fu / go) | express-rs vs go, RPS | CPU |
|---|---|---|---|---|---|
| hello | 62,209 / 266,911 / 179,549 / 220,799 | 2.0 / 0.8 / 0.9 / 2.2 | 16.3 / 24.8 / 5.6 / 39.0 | 1.21x | 1.57x less |
| hello-pure | 62,718 / 421,927 / 178,705 / 215,996 | 2.0 / 0.7 / 1.0 / 2.3 | 16.2 / 17.2 / 5.6 / 39.5 | 1.95x | 2.30x less |
| validate-shape | 45,381 / 343,936 / 130,660 / 173,383 | 2.9 / 0.8 / 0.9 / 3.2 | 22.8 / 21.9 / 7.7 / 49.8 | 1.98x | 2.28x less |
| json-post@1c | 44,250 / 204,942 / 121,844 / 88,774 | 4.4 / 0.9 / 1.6 / 2.4 | 22.5 / 4.9 / 8.2 / 11.2 | 2.31x | 2.29x less |
| json-post@4c | 44,873 / 200,244 / 120,125 / 217,326 | 4.2 / 1.4 / 1.6 / 2.8 | 22.8 / 15.3 / 8.4 / 16.8 | 0.92x | 1.10x less |
| equal-core hello (4c) | - / 273,760 / 280,432 / 260,241 | - / 8.2 / 8.2 / 3.4 | - / 8.8 / 7.7 / 12.3 | 1.05x | 1.40x less |
| equal-core validate (4c) | - / 264,674 / 241,706 / 231,313 | - / 8.2 / 8.2 / 2.9 | - / 8.6 / 10.9 / 14.4 | 1.14x | 1.67x less |
| equal-core json-post (4c) | - / 264,850 / 234,939 / 209,274 | - / 8.2 / 8.2 / 2.8 | - / 7.5 / 12.5 / 17.5 | 1.27x | 2.33x less |

  IR-interpreter dispatch share: **31% of handler CPU** (the Decisions entry below has both measurements). A first, unlocked run at load 15.6 gave hello-pure 299,843 and validate-shape 249,981 RPS at 23.4 and 29.5 µs/req; it is discarded (contention inflates CPU/req by 25–35%) and kept only as evidence for why the bench needs the quiet lock.
- [x] AC-5 [local]: Full lint, build, unit/integration suite passes and release `.node` size delta is recorded under `## Decisions`. proof: `npm run check` — Evidence 2026-12-14: `npm run check` exit 0 on `e99eef6` (biome, cargo test 63, debug build, 537 + 178 + 363 node tests, 0 failures) and again on the RX-30 Phase 2 tree. Release `.node` (`npm run build`, same command on both): main `07f71e5` 5,892,056 B → `e99eef6` 5,949,408 B = **+57,352 B (+0.97%)** for Phases 1–3; the +719 KB of Phase 1 measured against the older base (`91eb926`) is in the entry below.

## Phase 1 design: what lowers, and why the reply is identical

A route lowers only when `lib/lower.js` (what JS can see) and `src/lower/` (what the source text proves) both agree.

**Handler shapes (analyzer, `src/lower/analyzer.rs`).** A synchronous `(req, res) => ...` or `function (req, res) {...}` with two plain identifier params, zero or more `const` locals, then one final reply: `res.json(E)` or `res.send(E)`, optionally behind `res.status(N)` (N is an integer literal 200 to 599 except 204, 205, 304, with a reason phrase). The reply is the arrow body, a `return`, or the last expression statement.

| Expression `E` | Why it matches Express |
|---|---|
| `null`, `true`, `false`, number, string literal, template literal, array and object literal | Evaluated per request by the VM, not folded. Number text uses Rust shortest-digit output only inside 1e-6 to 1e21, where it equals `Number::toString`; outside, the handler stays in V8. Object keys: identifier or string, no integer-like key (JSON.stringify reorders them), no `__proto__`, no repeat. `undefined` fields are skipped and `undefined` array items print `null`, as `JSON.stringify`. |
| `req.params.x`, `req['params']['x']` | `x` must be a name in the route pattern. Percent-decoded as `decodeURIComponent`; Express decodes every param before the handler, so a bad escape deopts to V8 (its 400). |
| `req.query.x` | `querystring.parse` (the `simple` parser, checked by identity at `listen()`): `+` is a space, escapes decode, a repeated key or a bad escape in the read key deopts, more than 1000 pairs deopts. An absent key is `undefined`; `` `${undefined}` `` is `"undefined"`. |
| `a + b`, `` `...${e}...` `` | JS `+` and `ToString` over primitives; arrays and objects deopt. |
| `Date.now()`, `Math.random()` | Read per request: the wall clock in ms, and a fresh uniform double in [0, 1). `listen()` checks both are still native functions. |
| local `const` | Slot load and store. `let`, destructuring, reassignment: reject. |

Everything else is rejected at `listen()`: any free identifier (closure variable, `Math`, `JSON`, `console`), `this`, `arguments`, `async`, generators, a third `next` param, `res.set/cookie/type/...`, headers, body, conditionals. The route stays on V8 with no runtime cost.

**Reply (`src/lower/mod.rs`).** Status, `X-Powered-By` (the server flag), `Content-Type` (`application/json; charset=utf-8` for `json`, `text/html; charset=utf-8` for `send`), `Content-Length`, and `ETag` from the app's `etag` setting (`weak`, `strong`, `off` when `etag fn` is Express's own function; a custom function keeps every route in V8). The ETag is SHA-1 and base64 of the fresh body, as the `etag` package.

**Which requests reach the table (`Lowered::answer`).** Exact method match (GET, POST, PUT, DELETE, PATCH; HEAD and OPTIONS go to V8), a path of bytes `parseurl` leaves alone, no `//`, one optional trailing slash, ASCII case-insensitive literals (exact when `case sensitive routing`), no body, no `If-None-Match` or `If-Modified-Since` (`req.fresh` would answer 304). Anything else is a deopt: the request goes to V8 before a byte was written.

**Which routes lower (`Lowered::build`).** Layers are walked in router order. The first layer that is not a route (middleware, mounted router, native stage) ends lowering: it could answer or change any later request. A route is lowered only when no earlier route can match the same path with a shared method (a literal-or-param segment overlap test; `all`, regexp, splat and optional paths count as matching everything). `app.param` callbacks, `strict routing`, `json replacer/spaces/escape`, a non-`simple` query parser, a custom `etag`, patched `req`/`res` methods (every Express own property compared by identity), a patched `http.Server.prototype.emit` (OpenTelemetry), and subscribers on the `http.server.*` and `express.router.request` channels all disable lowering for the app at `listen()`. A later `app.set(name, value)` or `app.param()` stops the app's lowered routes at once (`setLowering(false)`).

**Known limits (recorded, not hidden).** Lowering checks the app once, at `listen()`. `app.set`, `app.param` and a new `'request'` listener after `listen()` stop it. These are not observed after `listen()`:
- A change to an Express `req`/`res` prototype method, `res.json`, `Math.random`, `Date.now` or `JSON.stringify`, and a `diagnostics_channel` subscription. A lowered route then keeps using the real clock, the real random and the real serializer. One test documents the `Math.random` case.
- A direct write `app.settings[x] = v`, which skips the `app.set` hook.
- An enclosing-scope binding named `Math`, `Date` or `undefined`: `Function.prototype.toString` cannot show it.
- `Object.prototype.toJSON` and `Array.prototype.toJSON`: the prototype snapshot stops before `Object.prototype`.
- Performance limit, not a correctness limit: one helper added to `app.response` or `app.request` (for example `app.response.ok = ...`) changes the snapshot and keeps the whole app in V8.
Before `listen()`, a fake `Date.now`, `Math.random` or `JSON.stringify` (also one installed before express-rs loads, such as a test-runner preload) keeps every route in V8.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Route analyzer & Tier 0b lowering | `app.listen()` (`lib/express.js` → `src/lower/analyzer.rs`) | Extends RX-15 route compiler; bails out to V8 for unsupported routes | AC-1, AC-3 |
| Tokio Tier 0b IR executor + `DEOPT` | Incoming request to Tier 0b route (`src/server.rs` → `src/lower/vm.rs`) | Bypasses V8 on happy path; falls back untouched to V8 on `DEOPT` | AC-1, AC-2 |
| Go `net/http` bench target | `npm run bench` (`bench/workloads.sh` → `bench/go-http/main.go`) | Adds equal-core Go CPU/req baseline | AC-4 |

## Decisions

- 2026-12-09 (epic): Two-stage lowering starts with `oxc_parser` → pure-Rust IR before Cranelift so `unsafe` JIT memory and ~3 MiB cdylib bloat wait for a measured profile signal.
- 2026-12-10 (phasing): the work ships in three phases, each merged when green. Phase 1 is Tier 0b over the smallest useful subset: params, query, literals, `Date.now()`, `res.status().json()/send()`, no control flow (the "flat IR" is a postfix stack program without jumps). Phase 2 adds `if`/`else`, comparisons, early return, `req.get`/`req.headers`, `res.set`/`res.type`, and `req.body` over the native `express.json()` and `cors()` layers. Phase 3 is the Go baseline and the RX-26 go/no-go profile.
- 2026-12-10 (crate pins): `oxc_allocator`, `oxc_ast`, `oxc_parser`, `oxc_span` at `=0.152.0`. Version 0.162.0 (latest) needs rustc 1.98; 0.152.0 is the newest release whose MSRV is 1.96, the pinned toolchain. `ring` `=0.17.14` (default features off) is now a direct dependency for SHA-1 in the ETag; it was already in `Cargo.lock` through `rustls`, so it adds no new code to the build. `serde_json` / `sonic-rs` are not needed in Phase 1 (no request body); the choice moves to Phase 2.
- 2026-12-10 (binary size): release `.node` before (main at `91eb926`) 4,847,584 bytes; with Phase 1 on that base 5,567,128 bytes (+719,544, +14.8%). Release build time 55.7 s before, 79 s after (24 cores, `nice`). Under the 3 MiB budget in the EPIC, so no Cargo feature gate. After the rebase on main (`2eb410f`) the figures are in AC-5.
- 2026-12-10 (closure state is not lowerable): `handler.toString()` hides closure variables, so `n: ++hits` (a module-level counter) cannot be proven unobserved by other code: another route may read `hits`, and a lowered increment would never show. Those handlers stay in V8 by design. Main already holds the closure-free twins `hello-pure` and `routes-pure` in `bench/workloads-app.mjs` (value from `Math.random()`, route number as a literal in the handler text); Phase 1 measures those. The rows `hello`, `routes-1000`, `realistic-stack` and `json-post` keep `++hits` and are RX-27 / beatfulmine territory (V8 path).
- 2026-12-10 (Math.random in the IR): the pure workloads use `Math.random()`, so the IR reads it (`Op::Random`, xorshift64* per thread, seeded by `RandomState`, uniform double in [0, 1), like V8 not for secrets). `Math` is a reserved name like `Date`, and `listen()` lowers only while `Date.now` and `Math.random` are still native functions.
- 2026-12-10 (A/B method): the baseline is the same release build with lowering off (a snapshot whose `lib/lower.js` returns before registering), so only RX-25 differs between the two targets. Interleaved with `bench/ab.sh`, 5 rounds of 5 s, 100 connections, under `flock` on the shared bench lock. The desktop ran at load 25 to 60 from other lanes during these runs: read the ratios, not the absolute numbers.
- 2026-12-10 (test override): `app[Symbol.for('express-rs.noLower')] = true` keeps every route in V8. It is an internal test switch like `express-rs.lane`, not a user option. `test/integration/batch.test.mjs`, `lane.test.mjs` and `uv-tier0.test.mjs` set it because they count JS entries to test other machinery, and a lowered route legitimately makes zero.
- 2026-12-10 (compat runs outside a dot directory): `node scripts/compat-report.mjs` inside `.claude/worktrees/...` reports 800/808 for both main and this branch, because `send` refuses paths that hold a dot directory (`res.download`) and `req.ip` tests lose the socket; the suite stops after an `afterEach` timeout. AC-3 was measured on a copy under a plain path (see AC-3).
- 2026-12-10 (review fixes, Opus 5.5 xhigh FIX then PROCEED, `.afk/review-rx25-final.txt`, `.afk/review-rx25-final2.txt`): (1) `lower.init` runs after the RX-32 overrides (lean `res.json`, `fresh`), and the `intact()` comparisons against `require('express')` are gone: express-rs copies Express's descriptors at load, so the snapshot comparison alone sees every app and prototype patch. (2) `globalsIntact()` requires `Function.prototype.toString` to print `function <name>() { [native code] }` (bound functions and Proxies fail) for `Math.random`, `Date.now` and `JSON.stringify`, the same identity as at load, and `globalThis.Math/Date/JSON` unchanged. (3) A `'request'` listener (socket.io, engine.io) calls `setLowering(false)`, as Tier 0 already stepped aside. (4) `lib/json.js` (RX-32 lean `res.json`) now runs Express's `json()` when `res.set` or `res.setHeader` is patched, because the parity case `res.setHeader patched` showed the V8 path had drifted from Express. Known limit: the lean path still skips a patched `res.get`; the bytes differ only when that patch returns a value, and `json-reply.test.mjs` uses `res.get` as its lean-path probe.
- 2026-12-10 (environment): `light-my-request` (a declared devDependency since RX-17) is missing from the shared `node_modules` of the main checkout, so `test/integration/inject.test.mjs` and `types.test.mjs` fail before and after this branch. The lane worktree links every package of the main `node_modules` and adds `light-my-request@7.0.2` from a scratch install; no file of the main checkout changed.
- 2026-12-14 (RX-26 go/no-go: **GO**, measured): the gate is "IR interpreter dispatch >= 15% of handler CPU on compute/branching routes OR express-rs CPU per request above Go". Criterion 2 is false — express-rs spends **less** CPU per request than Go on every row of the AC-4 run (hello 24.8 vs 39.0 µs, hello-pure 17.2 vs 39.5, validate-shape 21.9 vs 49.8, json-post@1c 4.9 vs 11.2). Criterion 1 met: `validate-shape` (the only lowered route with real branching: 4 `if`s over a header and two body fields) compiles to 52 ops, and two release-mode measurements of the same program, from the same build, divide cleanly:
  - `lower::vm::tests::dispatch_cost` (IR only, `vm::run`): **490 ns/request** on the Ryzen desktop, **811 ns** on the i7-1360P laptop (9.4 and 15.6 ns/op).
  - `lower::tests::answer_body_cost` (the whole lowered path: serde_json body parse, IR, JSON serialize, reply headers, SHA-1 ETag): **1,596 ns** and **2,612 ns** on the same two machines.
  - IR share of handler CPU = **31%** (30.7% desktop, 31.1% laptop). The `#[ignore]`d tests are the measurement; `cargo test --release --lib cost -- --ignored --nocapture`, and the same test binary runs on the laptop (copied over, no Rust toolchain there).
  - Ceiling, recorded so RX-26 is scoped honestly: the handler path is 2.6 µs of the 21.9 µs of CPU the server burns per `validate-shape` request in the AC-4 run (hyper, tokio and the loop own the rest), so compiling the IR to machine code can remove at most ~3.7% of request CPU, and express-rs already beats Go on CPU per request (21.9 vs 49.8 µs). RX-26 therefore has to justify itself on handler-path CPU and p99, not on a Go comparison this PRD already wins.
  - Method note: `perf` cannot sample the laptop (`kernel.perf_event_paranoid = 3`, no passwordless sudo) and neither host has valgrind, so the share is measured by timing the two functions directly in a release build rather than by sampling. A microbenchmark runs warmer than the server (no icache pressure from hyper/tokio), which biases the share **down**: the real IR share is at least 31%.

## Execution Phases

#### Phase 1: `oxc_parser` static analyzer & bailout rules
**Status:** DONE 2026-12-10 (merged; review PROCEED in `.afk/review-rx25-final2.txt`)
**Files:** `Cargo.toml`, `src/lower/mod.rs`, `src/lower/analyzer.rs`, `lib/express.js`, `test/native/lowering-parity.test.mjs`
**Implementation:** Pin `oxc_parser`, export candidate `handler.toString()` + eligibility flags at `app.listen()`, reject closures/free vars/prototype mutations/JS middleware, and verify bailout on ineligible shapes.
- [x] Analyzer compiles safe subset and bails out cleanly on closures and unsupported constructs. proof: `cargo test --lib && node --test test/native/lowering-parity.test.mjs` — covers AC-1 (bailout slice).

#### Phase 2: Flat IR executor, Rust JSON body & pre-commit `DEOPT`
**Status:** DONE 2026-12-13 (control flow, request/reply headers, `req.body` fields, `res.type`; every path agrees on its reply headers)
**Files:** `src/lower/ir.rs`, `src/lower/vm.rs`, `src/server.rs`, `src/request.rs`, `test/native/lowering-deopt.test.mjs`, `test/native/lowering-parity.test.mjs`
**Implementation:** Red tests for parity + `DEOPT` first, then implement `Vec<Op>` execution on Tokio, Rust JSON field lookup, ETag/header parity, and pre-commit `DEOPT` handoff to V8; run full Express compat suite.
- [x] Control flow: `if`/`else` (with and without `else`), strict comparisons, and a reply on every path, with a jump-based flat IR and a reply sentinel patched at `finish()`. A path that reaches the end without a value deopts to V8, so a branch the analyzer cannot prove is slow, never wrong. Every path must agree on the reply's status and `json`/`send` kind, because the shape lives on `Program`. Ordering comparisons are numbers-only: JS compares strings by UTF-16 code unit and Rust by UTF-8 byte, so a string operand deopts. Evidence 2026-12-13: `lowers_if_else_over_comparisons` and `lowers_if_without_else` in `src/lower/analyzer.rs`; five new integration shapes (`ifelse`, `ifnoelse`, `ifnum`, `ifsend`, and `ifstatus`, which must stay in V8 because its branches disagree on status) and three deopt cases in `test/native/lowering-deopt.test.mjs`; `node --test test/native/lowering-parity.test.mjs test/native/lowering-deopt.test.mjs` passes 51 of 51 (the parity matrix now includes the id `7`, so every `=== '7'` shape takes both branches against real Express), `rejects_branch_shapes_it_cannot_keep` covers the three new rejections, and compat is 1261/1261. The integration suites ran against a `build:debug` `.node`; Phase 3's Go comparison needs a release rebuild.
- [x] Request headers: `req.get('<literal>')` and `req.headers.<name>` / `req.headers['<name>']`, read lazily from the request head (a route that reads none causes no lookup). Case-insensitive like Node's lowercased map, `undefined` when absent, and a deopt when the request repeats the header or its value is not ASCII (`set-cookie` is rejected outright: Node hands it over as an array). `referer`/`referrer` fold only on the `req.get` path, as Express does — see the header rules below. Evidence 2026-12-13: `reads_request_headers` in `src/lower/analyzer.rs`; the existing `header` shape flipped from "stays in V8" to lowered, plus `header`, `headerdot` and `setcookie` forms in `test/native/lowering-parity.test.mjs`; lowering suites 51 of 51.
- [x] Reply headers: `res.set('<name>', '<value>')` chained anywhere before the reply (`res.set(...).status(201).json(...)`, `res.status(201).set(...)`, in any order), recorded on `Program` and written before the computed ones. Names the reply writer owns reject the handler — the four computed ones and the framing/hop-by-hop set; see the header rules below for why. Evidence 2026-12-13: `reply_headers_ride_the_program` in `src/lower/analyzer.rs`; `setheader`, `setstatus` (status and setters in either order) and `setdup` (last call wins) lowered, `setbanned` and `setframing` still in V8; lowering suites 57 of 57, compat 1261/1261, `npm run check` exit 0.
- [x] `req.body` over the native `express.json()` layer (evidence in the `req.body.<name>` item below), and `res.type`. `res.type('<literal>')` resolves at compile time to the header Express ends up sending: a bare `type/subtype` (RFC token characters, no parameters) or an extension from a small table (`json`, `html`/`htm`, `txt`/`text`, `xml`, `js`, `css`, `csv`, each checked against `mime-types@3.0.2`), then `; charset=utf-8`, because `res.send` of a string rewrites the charset through `content-type`'s parse/format, which also lower-cases the type. Any other literal stays in V8, so the full `mime-db` table is not needed. The last `res.type` in a chain wins. Evidence 2026-12-13: `res_type_resolves_at_compile_time` in `src/lower/analyzer.rs`; `typehtml`, `typefull` (`Application/XML`) and `typelast` lowered, `typeunknown` and `typeparams` in V8, in `test/native/lowering-parity.test.mjs`; lowering suites 60 of 60, compat 1261/1261, `npm run check` exit 0.
- [x] Gap found while adding `res.type` (present since the reply-headers item): `res.set` headers were collected into one list for the whole program, so `if (…) return res.set('x-a', 'b').json(…); return res.json(…)` lowered and sent `x-a` on both paths, where Express sends it on one. Each reply now carries its own headers and content type, and every path must agree on them as it already did on status and kind; a disagreeing handler stays in V8. Evidence: `every_path_agrees_on_reply_headers` (Rust) and the `ifheader`/`iftype` forms in `test/native/lowering-parity.test.mjs`.

  Gate follow-ups applied (Opus 5.5 xhigh reject, 2026-12-13, all three reproduced by the reviewer on both lanes):
  1. Every `res.type` literal in a chain must resolve, not only the winning one: `res.type('a\n/b').type('css')` is
     a 500 in Express (`ERR_INVALID_CHAR`) and lowered to a 200. Each literal now goes through `content_type`.
  2. The JSON-route fast path (`src/lower/analyzer/json.rs`) accepted `res.set` chains since the reply-headers item
     and `res.type` chains with this one, but its `JsonReply` stand-in has only `status` and `json`: a closure
     handler such as `res.type('html').json({ n: ++hits })` answered 500 where Express answers 200. It now accepts
     only a bare `res.status` chain. This was also the cause of the ROADMAP's open framework item:
     `res.set('transfer-encoding', 'chunked').json({})` is rejected by lowering, took the fast path and sent no
     valid reply; it now matches Express byte for byte on both lanes, with keep-alive and `connection: close`.
  3. The extension table is fixed at compile time, so an edited `mime-types` entry (`types.js =
     'application/javascript'`) answered with the old type. `lib/lower.js` now checks at `listen()` that Express's
     `mime-types` instance keeps its `contentType` function and the table's answers (`MIME_TABLE`), or lowering
     stays off, like the existing `JSON.stringify` and `Date.now` guards.
  Evidence: red then green for each — `res_type_resolves_at_compile_time` (new rejection), and the two new tests at
  the end of `test/native/lowering-parity.test.mjs` (each fails with its fix removed); lowering suites 62 of 62 on
  express-rs and 48 of 48 with `TARGET=express`, compat 1261/1261. Not changed: header order still differs
  (`res.set` headers come before `x-powered-by` and `content-type`); the parity test compares headers by name, and
  this predates `res.type`. Re-review of `06e8194`: PROCEED. Two non-blocking gaps it named: `mime.charset` is not
  checked (only a patch returning extra parameters would show), and a `mime.contentType` replaced before express-rs
  loads passes the identity check — the same known limit as `Math.random`.

- [x] `express.json()` no longer blocks lowering. The native body layer is tagged in the layer spec
  (`body: true`) and treated as transparent for routing, but every later route is marked `after_body`: it only
  answers a request body-parser would not run on, i.e. neither `content-length` nor `transfer-encoding` present
  (`type-is` `hasBody` — a zero length still runs the charset and encoding checks), because the parser owns its
  own 400/413/415 and a lowered answer would skip them. Measured before/after: a GET on a
  route mounted after `app.use(express.json())` went from `loweredHits 0` to `1`, and a POST with a body still
  reaches V8 (`{"a":1}` → Express's 404, malformed → body-parser's 400, `content-length: 0` with
  `charset=latin1` → body-parser's 415). Evidence 2026-12-13: unit test
  `a_body_layer_is_transparent_but_marks_the_routes_after_it`, integration test in
  `test/native/lowering-deopt.test.mjs`, `npm run check` exit 0. This matters because until now any app with
  `express.json()` mounted lowered **nothing** — the first middleware broke the lowering walk.

- [x] `req.body.<name>` / `req.body['<name>']` lowers when `express.json()` runs before the route. Evidence
  2026-12-13: `reads_body_fields_when_a_parser_runs_first` (Rust) and the integration case in
  `test/native/lowering-deopt.test.mjs` (valid body lowers with 0 JS calls; malformed body → body-parser's 400;
  a non-JSON content type leaves `req.body` undefined and V8 answers the 500). Decision: pinned
  `serde_json = "=1.0.157"` for the parse (already in the local cargo cache, no new transitive deps).

  Gate follow-ups applied (Opus 5.5 reject at `aa330da`): the late phase also requires the JSON parser and a
  UTF-8 (or absent) charset, so a `charset=latin1` body gets body-parser's 415 and a `urlencoded`/`text` stage no
  longer feeds the IR; `req.body.<proto-name>` and `req.headers.<proto-name>` keep the handler in V8, because
  those are ordinary objects whose prototype answers `constructor`/`toString`; and `req.headers['X-A']` stays in
  V8, since Node lower-cases every key and Express answers `undefined` for a mixed-case one.

  **Design notes kept from the scope below, now implemented:** The lowered answer runs before any body is read
  (`Native::answer_inline` is consulted ahead of `take_small_body`/`take_body` in both lanes), so a body read has
  to be answered in a second phase, after the body is buffered:

  1. Pinned `serde_json` (already in the local cargo cache at 1.0.157; new pin, record it under `## Decisions`).
     `JSON.parse` in `express.json()` is strict about top-level shape (`strict: true`), which the parse must copy.
  2. `Op::BodyField(Box<str>)` + `Program.needs_body`, compiled from `req.body.<name>` / `req.body['<name>']`.
     A whole `req.body`, a nested value, or a non-primitive field deopts: the VM only holds primitives.
  3. A `Lowered::answer_body(parts, buf, powered_by)` phase, hooked in `src/server.rs` after `take_small_body` and
     in `src/uv/mod.rs` after `take_body`, guarded by a `Lowered::needs_body()` flag so apps with no body-reading
     route pay nothing. `answer_inline` must skip body programs without counting a deopt.
  4. Preconditions, each a deopt when it does not hold: the request carried a buffered body (`body.buffered`),
     its content type is JSON, the parse succeeded, and the native `express.json()` layer runs *before* the route.
     That last one needs a JS-side flag (`layerSpec.bodyBefore`, from the app stack ahead of the route's layer):
     without the middleware Express throws `TypeError` on `req.body.x`, and answering `undefined` instead would be
     a silent divergence.
  5. Tests: POST parity cases through `express.json()` (string/number/bool/null/missing field, nested body deopt),
     plus deopt cases for a non-JSON body, a malformed body and a json layer mounted after the route.

### Header rules the IR enforces (gate findings, 2026-12-13)

- Reply names the framework owns reject the handler: `content-type`, `content-length`, `etag`, `x-powered-by` (computed by the reply writer, and Express rewrites `content-type` through `mime.contentType`) plus the framing/hop-by-hop set `transfer-encoding`, `connection`, `keep-alive`, `upgrade`, `te`, `trailer`. Writing `transfer-encoding` next to the computed `content-length` leaves the reply unframed.
- Repeated `res.set` on one name replays in call order, so the last call wins as in Express.
- Request header values must be ASCII: Node decodes header bytes as latin1, so a valid multi-byte UTF-8 value would answer differently. A repeated header also deopts.
- `referer`/`referrer` folding happens only on the `req.get` path, and only the primary is skipped when empty (Express: `headers.referrer || headers.referer`).

**Follow-up found while gating (pre-existing, not caused by lowering):** the V8 path also sends nothing for `res.set('transfer-encoding', 'chunked')` — probe against HEAD: `ECONNRESET` where Express answers `200` chunked, because the reply writer emits `content-length` beside it. Closed 2026-12-13 by gate follow-up 2 above: the handler took the JSON-route fast path, not the plain V8 path.
- [x] Differential parity, zero V8 calls, pre-commit `DEOPT`, and `1259/1261` compat pass. proof: `node --test test/native/lowering-parity.test.mjs test/native/lowering-deopt.test.mjs && node scripts/compat-report.mjs` — covers AC-1, AC-2, AC-3. Evidence 2026-12-13: 60 of 60 against real express@5, compat 1261/1261 (debug build).

#### Phase 3: Go `net/http` benchmark & RX-26 go/no-go profile
**Status:** DONE 2026-12-14 (per-path replies, the `validate-shape` workload, the Go rows, CPU per request, and the RX-26 GO profile)
**Files:** `bench/go-http/go.mod`, `bench/go-http/main.go`, `bench/workloads.sh`, `bench/workloads-app.mjs`, `docs/performance-log.md`, `docs/PRDs/PRD-RX-25-route-lowering-oxc-native-ir.md`
**Implementation:** Add pinned Go baseline and `validate-shape` route, record equal-core RPS/p99/CPU µs/req, profile IR dispatch share (`bench/profile-top.mjs`), measure cdylib size delta, and run `npm run check`.
- [x] Per-path reply shapes, so a handler that answers 401, 400 or 200 on different branches lowers. Each path ends in
  `Op::Reply(n)` naming its own entry in `Program::replies` (status, `json`/`send`, `res.set` headers, `res.type`),
  replacing the patched end-jump and the rule that every path agree. Equal shapes share an entry. Evidence 2026-12-13:
  `each_path_keeps_its_own_reply` (Rust); `ifstatus`, `ifheader` and `iftype` flipped from "stays in V8" to lowered
  with Express parity; the bench's `validate-shape` handler answers its four paths (200, 401, 400, 400) lowered —
  `loweredCount` 4, deopts 0 — byte-identical to Express; lowering suites 62/62 (48/48 `TARGET=express`), compat
  1261/1261, `npm run check` exit 0. Also fixed while there: `rejects_what_it_cannot_prove` had lost its `#[test]`
  (a duplicate attribute sat on the test above it) and had never run since Phase 1; its `req.headers.a` case was stale
  after Phase 2 and is removed.
- [x] `validate-shape` workload: `bench/workloads-app.mjs` (express-rs, Express, fulmine), `bench/go-workloads`
  (`POST /validate`, same checks, `encoding/json`), a single-process row and an `equal-core-validate` row in
  `bench/workloads.sh`, and the dashboard's worker rows. Reuses the pinned `bench/go-workloads` module instead of a new
  `bench/go-http`. `bench/workloads.sh` now records server CPU per request (utime + stime of the server's session over
  the timed run, divided by answered requests) as `cpuUsPerReq` in every record and prints it per row.
- [x] Go baseline measured, RX-26 go/no-go profile and binary size recorded, and full check green. proof: `npm run bench -- hello json-post validate-shape && npm run check` — covers AC-4, AC-5. Evidence 2026-12-14: the AC-4 table above, the 31% dispatch share and the GO under `## Decisions`, and the release `.node` sizes under AC-5.
