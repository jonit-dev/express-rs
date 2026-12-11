# EPIC — Beat Go on JS Routes (Route-Level AOT Lowering & V8 Fast Path)

**Status:** PROPOSED (Wave 7 — post-launch horizon)
**Priority:** P3 — post-launch research and differentiation epic; does not block Waves 1–6 or RX-05 launch.
**Owner:** Agent
**Depends on:** [PRD-RX-13](PRD-RX-13-positioning-benchmark-suite.md), [PRD-RX-15](PRD-RX-15-json-post-throughput-native-prematch.md), [PRD-RX-22](PRD-RX-22-libuv-lane-parity-and-cutover.md) (plus [PRD-RX-23](PRD-RX-23-offload-pool-batched-return.md) for the shared offload pool in RX-28)
**Architecture:** [`../architecture.md`](../architecture.md#horizon-wave-7-post-launch-beating-go-on-js-routes) · **Roadmap:** [`ROADMAP.md`](ROADMAP.md)

## Why this epic exists (the physics wall)

While a route handler runs inside V8, parity with `fulmine.js` is the theoretical ceiling: both servers execute the same JS code on the same V8 engine. Against Go `net/http`, V8 loses on CPU-per-request not merely because Go is ahead-of-time compiled (V8 TurboFan emits aggressive machine code), but because JavaScript's dynamic semantics force runtime type guards, heap pointer chases, and GC pauses, whereas Go lays out static structs on the stack with zero runtime type checks.

Beating Go without shims or user code rewrites requires separating workloads along the real physics wall:

- **Beatable (simple-to-medium closure-free JS routes):** routing, header/auth checks, query/param validation, JSON shaping, and error-branch responses. Lowered selectively at `app.listen()` out of V8 onto the multi-core Tokio pool, these routes execute with zero V8 entry, zero V8 GC, zero FFI, and no Go runtime GC.
- **Not beatable on single-request CPU without leaving V8 (arbitrary dynamic JS):** routes calling closures, deep npm dependency trees, or dynamic object mutation must stay in V8. For those routes, we eliminate per-field napi marshaling (`RX-27`) and match Go's multi-core throughput scaling via an opt-in shared-pool worker mode (`RX-28`).

## Feasibility & design decisions

1. **Two-stage route lowering (`oxc` → native Rust IR first, `cranelift-jit` second):**
   Most simple-to-medium routes spend ~90% of CPU in HTTP/query/JSON parsing and response serialization rather than scalar arithmetic. [RX-25](PRD-RX-25-route-lowering-oxc-native-ir.md) compiles the `oxc_parser`-verified AST into a flat native Rust IR executed directly on Tokio (zero `unsafe` JIT memory, no `PROT_EXEC`/`MAP_JIT`/SELinux failures, no Cranelift binary bloat, and keeps `req.body` completely in Rust where SIMD JSON beats V8). [RX-26](PRD-RX-26-cranelift-route-jit.md) adds `cranelift-jit` x86_64/aarch64 machine-code emission **only** if RX-25's profile shows IR dispatch overhead ≥15% of handler CPU or RX-25 still trails Go `net/http` on CPU-per-request.
2. **Soundness via `listen()`-time bailout + pre-commit runtime `DEOPT`:**
   `fn.toString()` returns only function source, not V8's captured lexical closure. Any outer-scope free variable, `[native code]`/bound function, prototype monkey-patch, custom JSON replacer, or preceding JS middleware (`morgan`, `helmet`, `AsyncLocalStorage`) bails out at `app.listen()` and stays on V8. At runtime, JS dynamic edge cases (duplicate query keys `?q=a&q=b`, unexpected JSON shapes, coercion edges) trigger an immediate pre-commit `DEOPT` before any response bytes or headers are written, falling back cleanly to V8.
3. **Honest V8 fast path (zero-change ABI + opt-in multi-isolate):**
   [RX-27](PRD-RX-27-flat-binary-abi.md) cuts napi boundary overhead with zero user code changes by passing flat integer `(offset, len)` slices in `ArrayBuffer`/`SharedArrayBuffer`. By contrast, transparent zero-code-change V8 isolate cloning is impossible in Node.js (live JS closures, singletons, and DB pools cannot be serialized across isolates, and raw `v8::Isolate` breaks `napi` ABI stability), so [RX-28](PRD-RX-28-multi-isolate-worker-pool.md) is **explicitly opt-in** (`app.listen(port, { workers: 'auto' })`) over `worker_threads` + `SO_REUSEPORT`, sharing one process-wide Rust Tokio offload pool.

## Architecture & execution flow

```mermaid
flowchart LR
  P15["RX-15 route compiler"] --> R25["RX-25 oxc + native IR<br/>(Tier 0b on Tokio)"]
  P22["RX-22 libuv lane"] --> R25
  P13["RX-13 bench suite"] --> R25
  R25 -- "go: IR dispatch >= 15% or misses Go" --> R26["RX-26 Cranelift JIT<br/>(x86_64 / aarch64)"]
  P22 --> R27["RX-27 flat binary ABI<br/>(ArrayBuffer / SAB)"]
  P22 --> R28["RX-28 multi-isolate V8<br/>(worker_threads + SO_REUSEPORT)"]
  P23["RX-23 shared offload pool"] --> R28
```

## Child PRDs

| PRD | Goal | Zero user code changes? | Complexity | Depends on | Exit gate |
|---|---|---|---|---|---|
| [RX-25](PRD-RX-25-route-lowering-oxc-native-ir.md) | `oxc_parser` subset analyzer + flat native Rust IR + `DEOPT` + Go baseline | Yes | 9 (HIGH) | RX-13, RX-15, RX-22 | Differential parity + 0 V8 calls on lowered routes + 1259/1261 compat + Go CPU/req profile |
| [RX-26](PRD-RX-26-cranelift-route-jit.md) | Conditional `cranelift-jit` x86_64/aarch64 backend over RX-25 IR | Yes | 10 (HIGH) | RX-25 (go decision) | Beat Go `net/http` CPU/req + `PROT_EXEC` graceful fallback + CI matrix + size audit |
| [RX-27](PRD-RX-27-flat-binary-abi.md) | `ArrayBuffer` / `SharedArrayBuffer` flat binary ABI for V8-bound routes | Yes | 7 (HIGH) | RX-20, RX-22, RX-23 | ≥10% V8-route RPS gain (or floor recorded) + Rule 2 lazy FFI + lifetime isolation |
| [RX-28](PRD-RX-28-multi-isolate-worker-pool.md) | Multi-isolate `worker_threads` + `SO_REUSEPORT` sharing one Tokio pool | **No (opt-in)** | 7 (HIGH) | RX-09, RX-22, RX-23 | Multi-core worker spread + single shared Tokio pool + cross-worker shutdown drain |
| [RX-29](PRD-RX-29-etag-freshness-off-v8.md) | Weak ETag + `req.fresh` computed in Rust off the V8 thread | Yes | 5 (MEDIUM) | RX-20, RX-22, RX-23 | Profile go/no-go + byte-identical ETag/304 + ≥5% RPS or floor |
| [RX-30](PRD-RX-30-native-json-body-validation.md) | Opt-in `express.validate({ body })` JSON Schema subset in Rust | **No (opt-in)** | 6 (MEDIUM) | RX-03, RX-19, RX-23 | 400 with 0 JS calls + Ajv parity + ≥20% RPS vs Ajv or floor |

## Risks & invariants

- **`fn.toString()` closure blindness:** static scope analysis must reject every free identifier not bound as a parameter, local `const`/`let`, or whitelisted safe built-in; zero false positives on closure capture.
- **Express 5 compatibility invariant:** enabling route lowering globally must keep the vendored Express 5 suite at `1259/1261` (`node scripts/compat-report.mjs`) and keep every integration test identical between `express-rs` and `TARGET=express`.
- **JIT memory policy (`PROT_EXEC` / `MAP_JIT` / SELinux):** Cranelift executable pages must obey W^X (`RW` -> `RX`) and fall back transparently to RX-25's Rust IR (never aborting startup or requests) if the OS refuses `PROT_EXEC`.
- **Binary size budget:** `express-rs` ships prebuilt `.node` artifacts (~3 MB baseline). Keep `oxc_parser` lean and measure Cranelift cdylib growth; gate behind a Cargo feature (`route-jit`) if cdylib bloat exceeds 3 MiB.
- **Benchmark honesty (`AGENTS.md` Rule 3):** unlike constant-handler pre-baking, general-purpose route lowering genuinely parses `:id`/query/JSON, evaluates validation/conditionals, computes ETag/headers, and serializes a fresh JSON payload per request. Every published comparison against Go `net/http` must disclose which routes executed via Tier 0b lowering vs V8 and run equal-core processes with identical inputs.
