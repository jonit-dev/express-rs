# EPIC — Beat Go on JS Routes (Route-Level AOT Lowering & V8 Fast Path)

**Status:** IN PROGRESS. [RX-37](done/PRD-RX-37-equal-core-go-throughput.md) verified equal-core GET and JSON throughput on Linux.
**Priority:** P3 — post-launch research and differentiation epic; does not block Waves 1–6 or RX-05 launch.
**Owner:** Agent
**Depends on:** [PRD-RX-13](PRD-RX-13-positioning-benchmark-suite.md), [PRD-RX-15](PRD-RX-15-json-post-throughput-native-prematch.md), [PRD-RX-22](PRD-RX-22-libuv-lane-parity-and-cutover.md) (plus [PRD-RX-23](PRD-RX-23-offload-pool-batched-return.md) for the shared offload pool in RX-28)
**Architecture:** [`../architecture.md`](../architecture.md#horizon-wave-7-post-launch-beating-go-on-js-routes) · **Roadmap:** [`ROADMAP.md`](ROADMAP.md)

## What the benchmarks establish

The runtime can execute a proven subset of closure-free routes in Rust. Dynamic handlers
still run in V8. Routing, parsing, scheduling and reply overhead affect total throughput,
even when the JavaScript engines are the same.

[RX-37 results](../performance-log.md#2026-12-11--rx-37-equal-core-results) show that four
isolates can exceed Go net/http throughput for dynamic GET and JSON POST. Go used less
memory. Latency varied by host and offered load. These measurements cover the two
workloads and leave arbitrary application performance open.

## Feasibility & design decisions

1. **Two-stage route lowering (`oxc` → native Rust IR first, `cranelift-jit` second):**
   Most simple-to-medium routes spend ~90% of CPU in HTTP/query/JSON parsing and response serialization rather than scalar arithmetic. [RX-25](done/PRD-RX-25-route-lowering-oxc-native-ir.md) compiles the `oxc_parser`-verified AST into a flat native Rust IR executed directly on Tokio (zero `unsafe` JIT memory, no `PROT_EXEC`/`MAP_JIT`/SELinux failures, no Cranelift binary bloat, and keeps `req.body` completely in Rust where SIMD JSON beats V8). [RX-26](PRD-RX-26-cranelift-route-jit.md) adds `cranelift-jit` x86_64/aarch64 machine-code emission **only** if RX-25's profile shows IR dispatch overhead ≥15% of handler CPU or RX-25 still trails Go `net/http` on CPU-per-request.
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
  R27 --> R54["RX-54 ordered native prefix"]
  R49["RX-49 prepared headers"] --> R54
  R54 -- "measured adapter costs" --> R55["RX-55 opt-in cookies and logging"]
```

## Child PRDs

| PRD | Goal | Zero user code changes? | Complexity | Depends on | Exit gate |
|---|---|---|---|---|---|
| [RX-25](done/PRD-RX-25-route-lowering-oxc-native-ir.md) | `oxc_parser` subset analyzer + flat native Rust IR + `DEOPT` + Go baseline | Yes | 9 (HIGH) | RX-13, RX-15, RX-22 | Differential parity + 0 V8 calls on lowered routes + 1261/1261 compat + Go CPU/req profile |
| [RX-26](PRD-RX-26-cranelift-route-jit.md) | Conditional `cranelift-jit` x86_64/aarch64 backend over RX-25 IR | Yes | 10 (HIGH) | RX-25 (go decision) | Beat Go `net/http` CPU/req + `PROT_EXEC` graceful fallback + CI matrix + size audit |
| [RX-27](PRD-RX-27-flat-binary-abi.md) | `ArrayBuffer` / `SharedArrayBuffer` flat binary ABI for V8-bound routes | Yes | 7 (HIGH) | RX-20, RX-22, RX-23 | ≥10% V8-route RPS gain (or floor recorded) + Rule 2 lazy FFI + lifetime isolation |
| [RX-28](PRD-RX-28-multi-isolate-worker-pool.md) | Multi-isolate `worker_threads` + `SO_REUSEPORT` sharing one Tokio pool | **No (opt-in)** | 7 (HIGH) | RX-09, RX-22, RX-23 | Multi-core worker spread + single shared Tokio pool + cross-worker shutdown drain |
| [RX-29](PRD-RX-29-etag-freshness-off-v8.md) | Weak ETag + `req.fresh` computed in Rust off the V8 thread | Yes | 5 (MEDIUM) | RX-20, RX-22, RX-23 | Profile go/no-go + byte-identical ETag/304 + ≥5% RPS or floor |
| [RX-30](done/PRD-RX-30-native-json-body-validation.md) | Opt-in `express.validate({ body })` JSON Schema subset in Rust | **No (opt-in)** | 6 (MEDIUM) | RX-03, RX-19, RX-23 | 400 with 0 JS calls + Ajv parity + ≥20% RPS vs Ajv or floor |
| [RX-37](done/PRD-RX-37-equal-core-go-throughput.md) | Choose the lane per isolate and dispatch synchronous JSON GET | **No (opt-in workers)** | 3 (LOW) | RX-28, RX-32 | Four-worker GET and POST exceed Go req/s with zero errors |
| RX-54 | [Compiled native middleware pipeline](PRD-RX-54-compiled-native-middleware-pipeline.md) | Yes | 6 (HIGH, compatibility) | RX-27, RX-49 | Unchanged realistic-stack ≥2× Fulmine on ordinary and worker rows |
| RX-55 | [Opt-in native cookies and access logging](done/PRD-RX-55-native-cookies-access-logging.md) | **No (opt-in)** | 6 (HIGH, compatibility) | RX-54 profile and continuation | Cookie and log parity, separate opt-in comparison ≥2× Fulmine |

## Risks & invariants

- **`fn.toString()` closure blindness:** static scope analysis must reject every free identifier not bound as a parameter, local `const`/`let`, or whitelisted safe built-in; zero false positives on closure capture.
- **Express 5 compatibility invariant:** enabling route lowering globally must keep the vendored Express 5 suite at `1261/1261` (`node scripts/compat-report.mjs`) and keep every integration test identical between `express-rs` and `TARGET=express`.
- **JIT memory policy (`PROT_EXEC` / `MAP_JIT` / SELinux):** Cranelift executable pages must obey W^X (`RW` -> `RX`) and fall back transparently to RX-25's Rust IR (never aborting startup or requests) if the OS refuses `PROT_EXEC`.
- **Binary size budget:** `express-rs` ships prebuilt `.node` artifacts (~3 MB baseline). Keep `oxc_parser` lean and measure Cranelift cdylib growth; gate behind a Cargo feature (`route-jit`) if cdylib bloat exceeds 3 MiB.
- **Benchmark honesty (`AGENTS.md` Rule 3):** unlike constant-handler pre-baking, general-purpose route lowering genuinely parses `:id`/query/JSON, evaluates validation/conditionals, computes ETag/headers, and serializes a fresh JSON payload per request. Every published comparison against Go `net/http` must disclose which routes executed via Tier 0b lowering vs V8 and run equal-core processes with identical inputs.
