# PRD-RX-25 — Selective Route Lowering: Oxc Analyzer & Native Rust IR (Tier 0b)

**Status:** NOT STARTED
**Priority:** P3 — Wave 7 post-launch epic ([EPIC-beat-go-js-routes](EPIC-beat-go-js-routes.md)); targets beating Go `net/http` CPU-per-request on simple-to-medium JS routes without touching user code. Does not block Waves 1–6 or RX-05.
**Complexity:** 9 (HIGH) — 6–10 files (+2), new compiler/IR module (+2), JS-semantics soundness and pre-commit `DEOPT` state across Rust and V8 (+2), new pinned crates (`oxc_parser`, `serde_json` or `sonic-rs`) (+1), Go `net/http` benchmark across a build boundary (+1), Express compat regression risk (+1); risk override: semantic-correctness boundary, because a miscompiled route silently serves wrong HTTP responses.
**Owner:** Agent
**Depends on:** PRD-RX-13 (`npm run bench`), PRD-RX-15 (compiled route table + middleware eligibility), PRD-RX-22 (libuv lane baseline and cutover).

## Context

Architecture: [architecture.md](../architecture.md), Horizon (Wave 7) — Tier 0b. Even after RX-20/RX-21 match `fulmine.js` on JS-handled routes, V8 still emits runtime type guards and chases heap objects, so Go `net/http` wins on CPU-per-request. Simple-to-medium routes (auth checks, param/query validation, JSON shaping, CRUD transforms) spend most CPU in HTTP/query/JSON parsing and serialization rather than scalar arithmetic.

Rather than jumping straight to `unsafe` native JIT codegen, Stage 1 lowers verified closure-free JS handlers parsed via `oxc_parser` into a flat native Rust IR executed directly on the multi-core Tokio pool. That delivers zero V8 entry, zero V8 GC, zero FFI, and Rust-side JSON body parsing (`req.body` stays in Rust without building V8 objects), while giving us a clean profile to decide if Cranelift JIT ([PRD-RX-26](PRD-RX-26-cranelift-route-jit.md)) is worth its complexity.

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

- Generating x86_64/ARM64 machine code (`cranelift-jit` belongs to conditional [PRD-RX-26](PRD-RX-26-cranelift-route-jit.md)).
- Supporting closures, arbitrary npm dependencies, async DB I/O, or user-defined middleware inside Tier 0b.
- Constant-only handler pre-baking for benchmarks (banned by `AGENTS.md` rule 3; lowered routes must parse inputs and serialize fresh responses per request).

## Acceptance Criteria

- [ ] AC-1 [local]: Differential parity across 50+ eligible and ineligible handlers (closures, prototype patches, Unicode, `undefined` fields, status/ETag/headers) matches Express 5 byte-for-byte, and eligible happy-path requests record `getJsCalls() === 0`. proof: `node --test test/native/lowering-parity.test.mjs` — Evidence: pending.
- [ ] AC-2 [local]: Runtime `DEOPT` fallback on duplicate query keys (`?q=a&q=b`), non-object JSON bodies, and dynamic edge cases aborts before writing headers/body, serves the Express-identical response via V8, and increments the deopt counter. proof: `node --test test/native/lowering-deopt.test.mjs` — Evidence: pending.
- [ ] AC-3 [local]: The vendored Express 5 compat suite still passes `1259/1261` with route lowering enabled globally. proof: `node scripts/compat-report.mjs` — Evidence: pending.
- [ ] AC-4 [local]: Equal-core benchmark vs Go `net/http` (`bench/go-http/main.go`) on `hello`, `json-post`, and `validate-shape` records RPS, p99, CPU µs/req, and IR-interpreter dispatch share in `docs/performance-log.md` (go/no-go input for RX-26). proof: `npm run bench -- hello json-post validate-shape` — Evidence: pending.
- [ ] AC-5 [local]: Full lint, build, unit/integration suite passes and release `.node` size delta is recorded under `## Decisions`. proof: `npm run check` — Evidence: pending.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Route analyzer & Tier 0b lowering | `app.listen()` (`lib/express.js` → `src/lower/analyzer.rs`) | Extends RX-15 route compiler; bails out to V8 for unsupported routes | AC-1, AC-3 |
| Tokio Tier 0b IR executor + `DEOPT` | Incoming request to Tier 0b route (`src/server.rs` → `src/lower/vm.rs`) | Bypasses V8 on happy path; falls back untouched to V8 on `DEOPT` | AC-1, AC-2 |
| Go `net/http` bench target | `npm run bench` (`bench/workloads.sh` → `bench/go-http/main.go`) | Adds equal-core Go CPU/req baseline | AC-4 |

## Decisions

- 2026-12-09 (epic): Two-stage lowering starts with `oxc_parser` → pure-Rust IR before Cranelift so `unsafe` JIT memory and ~3 MiB cdylib bloat wait for a measured profile signal.

## Execution Phases

#### Phase 1: `oxc_parser` static analyzer & bailout rules
**Status:** NOT STARTED
**Files:** `Cargo.toml`, `src/lower/mod.rs`, `src/lower/analyzer.rs`, `lib/express.js`, `test/native/lowering-parity.test.mjs`
**Implementation:** Pin `oxc_parser`, export candidate `handler.toString()` + eligibility flags at `app.listen()`, reject closures/free vars/prototype mutations/JS middleware, and verify bailout on ineligible shapes.
- [ ] Analyzer compiles safe subset and bails out cleanly on closures and unsupported constructs. proof: `cargo test --lib && node --test test/native/lowering-parity.test.mjs` — covers AC-1 (bailout slice).

#### Phase 2: Flat IR executor, Rust JSON body & pre-commit `DEOPT`
**Status:** NOT STARTED
**Files:** `src/lower/ir.rs`, `src/lower/vm.rs`, `src/server.rs`, `src/request.rs`, `test/native/lowering-deopt.test.mjs`, `test/native/lowering-parity.test.mjs`
**Implementation:** Red tests for parity + `DEOPT` first, then implement `Vec<Op>` execution on Tokio, Rust JSON field lookup, ETag/header parity, and pre-commit `DEOPT` handoff to V8; run full Express compat suite.
- [ ] Differential parity, zero V8 calls, pre-commit `DEOPT`, and `1259/1261` compat pass. proof: `node --test test/native/lowering-parity.test.mjs test/native/lowering-deopt.test.mjs && node scripts/compat-report.mjs` — covers AC-1, AC-2, AC-3.

#### Phase 3: Go `net/http` benchmark & RX-26 go/no-go profile
**Status:** NOT STARTED
**Files:** `bench/go-http/go.mod`, `bench/go-http/main.go`, `bench/workloads.sh`, `bench/workloads-app.mjs`, `docs/performance-log.md`, `docs/PRDs/PRD-RX-25-route-lowering-oxc-native-ir.md`
**Implementation:** Add pinned Go baseline and `validate-shape` route, record equal-core RPS/p99/CPU µs/req, profile IR dispatch share (`bench/profile-top.mjs`), measure cdylib size delta, and run `npm run check`.
- [ ] Go baseline measured, RX-26 go/no-go profile and binary size recorded, and full check green. proof: `npm run bench -- hello json-post validate-shape && npm run check` — covers AC-4, AC-5.
