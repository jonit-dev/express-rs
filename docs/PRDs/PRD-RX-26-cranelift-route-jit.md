# PRD-RX-26 — Cranelift JIT Backend for Lowered Routes (Tier 0b-JIT)

**Status:** UNBLOCKED 2026-12-14 — RX-25 Phase 3 recorded a **GO** (IR dispatch 31% of handler CPU on `validate-shape`; see PRD-RX-25 Decisions). Not started: Phase 1 is the first cut.
**Priority:** P3 — conditional Wave 7 backend ([EPIC-beat-go-js-routes](EPIC-beat-go-js-routes.md)); starts ONLY if PRD-RX-25 Phase 3 shows IR interpreter dispatch ≥15% of handler CPU on compute/branching routes OR RX-25 still trails Go `net/http` on CPU-per-request.
**Complexity:** 10 (HIGH) — 6–10 files (+2), new JIT codegen backend (+2), `unsafe` executable W^X/`MAP_JIT` memory and JIT→Rust trampolines (+2), cross-arch x86_64/aarch64 + release binary size boundary (+2), pinned `cranelift-*` crates (+2); risk override: `unsafe` executable page management and C-ABI calling convention correctness across architectures.
**Owner:** Agent
**Depends on:** PRD-RX-25 (go decision recorded in Phase 3 profile).

## Context

Architecture: [architecture.md](../architecture.md), Horizon (Wave 7) — Tier 0b-JIT. If RX-25's native Rust IR already matches or beats Go `net/http` on I/O- and JSON-bound routes because parsing/serialization dominates, JIT compilation adds complexity without payoff. However, on routes with heavier branching, loops, validation rules, or arithmetic, an IR dispatch loop can leave ~15–30% CPU on the table relative to straight-line machine code.

Compiling RX-25's **already-verified** flat IR (not raw JS AST) to x86_64 and aarch64 native code via Cranelift removes interpreter dispatch while inheriting all of RX-25's closure checks and pre-commit `DEOPT` invariants.

## Solution

1. **Lower RX-25 IR to Cranelift IR (`src/lower/jit.rs`):**
   - Translate `Vec<Op>` basic blocks, conditionals, loops, and `f64`/integer operations into Cranelift SSA IR using pinned `cranelift-codegen`, `cranelift-module`, and `cranelift-jit`.
   - Call compact `extern "C"` Rust runtime helpers for HTTP header/param/query/JSON field lookups, scratch-buffer JSON serialization, and `DEOPT` signaling.
2. **W^X memory & graceful OS fallback:**
   - Allocate JIT pages writable (`RW`), finalize and flip to executable (`RX` / macOS `MAP_JIT`), never leaving `RWX` mappings active.
   - If executable-memory allocation fails at runtime (SELinux `execmem` denial, hardened container, unsupported architecture), silently disable JIT compilation for the process and execute through RX-25's pure-Rust IR — never panic or abort startup.
3. **Binary size discipline:**
   - Measure stripped release `.node` size growth across `linux-x64-gnu` and `win32-x64`; if Cranelift adds >3 MiB, gate behind a Cargo feature (`route-jit`) or optional split-target packaging recorded under `## Decisions`.

## Non-Goals

- Parsing JS directly in Cranelift (always compiles RX-25's verified flat IR).
- Speculative inline caches or runtime type feedback inside V8-bound dynamic routes.
- Executing JIT pages on environments that deny `PROT_EXEC` (fallback to RX-25 IR is mandatory).

## Acceptance Criteria

- [ ] AC-1 [local]: Every RX-25 parity and `DEOPT` test produces byte-identical output under Cranelift JIT (`ROUTE_JIT=1` internal test switch) and under forced RX-25 IR (`ROUTE_JIT=0`). proof: `node --test test/native/lowering-parity.test.mjs test/native/lowering-deopt.test.mjs` — Evidence: pending.
- [ ] AC-2 [local]: When executable-memory allocation fails (simulated via `test-hooks` fault injection), the server starts cleanly and serves all Tier 0b routes via RX-25 IR with zero errors. proof: `node --test test/native/jit-fallback.test.mjs` — Evidence: pending.
- [ ] AC-3 [local]: The vendored Express 5 compat suite still passes `1259/1261` with Cranelift JIT enabled. proof: `node scripts/compat-report.mjs` — Evidence: pending.
- [ ] AC-4 [local]: Equal-core benchmark vs Go `net/http` (`hello`, `json-post`, `validate-shape`, plus a compute/branching validation route) beats Go on CPU µs/req and RPS and beats RX-25 IR on compute/branching, with stripped `.node` size delta recorded under `## Decisions`. proof: `npm run bench -- hello json-post validate-shape` — Evidence: pending.
- [ ] AC-5 [shared]: GitHub Actions release matrix (`linux-x64-gnu`, `linux-x64-musl`, `darwin-arm64`, `win32-x64`) compiles and passes the JIT + fallback smoke test. proof: `.github/workflows/release.yml` pre-release tag run (actor: agent pushes tag) — Evidence: pending.

## Blocked on

- AC-5 requires hosted GitHub Actions runners for macOS/Windows/musl; unblocked by an agent pushing a pre-release tag via the RX-05 workflow (no human step).

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Cranelift JIT compiler | Tier 0b route compile at `app.listen()` (`src/lower/mod.rs` → `src/lower/jit.rs`) | Compiles RX-25 IR when `PROT_EXEC` is allowed; degrades to RX-25 IR otherwise | AC-1, AC-2 |
| Native machine-code dispatch | Tier 0b Tokio request executor (`src/lower/vm.rs` function pointer call) | Replaces IR match loop when JIT handle exists; shares `DEOPT` return path | AC-1, AC-4 |

## Decisions

- 2026-12-09 (epic): Conditional execution — do not unlock until RX-25 Phase 3 profile proves IR dispatch ≥15% of CPU or misses Go `net/http` CPU-per-request.
- 2026-12-14 (gate result: **GO**): RX-25 Phase 3 measured the IR at 490 ns (Ryzen) / 811 ns (i7-1360P) per `validate-shape` request against 1,596 / 2,612 ns for the whole lowered handler path, so interpreter dispatch is **31%** of handler CPU, double the 15% bar. The other clause of the gate is false: express-rs spends less CPU per request than Go `net/http` on every row (json-post@1c 4.9 vs 11.2 µs, hello-pure 17.2 vs 39.5, validate-shape 21.9 vs 49.8, hello 24.8 vs 39.0). Both numbers are in PRD-RX-25 `## Decisions`.
- 2026-12-14 (scope from the measurement, before any code): the handler path is 2.6 µs of the 21.9 µs of CPU the server burns per `validate-shape` request in the AC-4 run, so the JIT's whole upside is ~3.7% of request CPU and it cannot make express-rs beat Go "more" — it is already 1.10–2.30x cheaper per request than Go on every row. AC-4 is therefore read as: the JIT must beat RX-25 IR on **handler-path** CPU and p99 for compute/branching routes, with the stripped `.node` delta recorded, and the Go rows are reported for completeness, not as the win condition. If the Phase 1 spike cannot show that on `validate-shape`, stop there and record the negative result instead of finishing Phases 2–3.

## Execution Phases

#### Phase 1: Cranelift spike, W^X mapping & fallback
**Status:** NOT STARTED
**Files:** `Cargo.toml`, `src/lower/jit.rs`, `src/lower/mod.rs`, `src/lib.rs`, `test/native/jit-fallback.test.mjs`
**Implementation:** Pin Cranelift crates, compile `hello` IR to native code on x86_64, implement `extern "C"` lookup/write helpers, add `test-hooks` fault injection for `PROT_EXEC` denial, and prove clean fallback to RX-25 IR.
- [ ] `hello` JIT runs natively and `PROT_EXEC` denial degrades cleanly to RX-25 IR. proof: `cargo test --lib && node --test test/native/jit-fallback.test.mjs` — covers AC-1 (hello slice), AC-2.

#### Phase 2: Full RX-25 IR coverage & compat gate
**Status:** NOT STARTED
**Files:** `src/lower/jit.rs`, `src/lower/vm.rs`, `test/native/lowering-parity.test.mjs`, `test/native/lowering-deopt.test.mjs`
**Implementation:** Implement remaining RX-25 IR ops (conditionals, arithmetic, JSON reads/writes, `DEOPT` exit), verify `ROUTE_JIT=1` vs `ROUTE_JIT=0` byte parity, and run the Express 5 compat suite.
- [ ] Full IR parity, `DEOPT`, and `1259/1261` compat pass under JIT. proof: `node --test test/native/lowering-parity.test.mjs test/native/lowering-deopt.test.mjs && node scripts/compat-report.mjs` — covers AC-1, AC-3.

#### Phase 3: Cross-platform CI, binary size audit & Go benchmark
**Status:** NOT STARTED
**Files:** `.github/workflows/release.yml`, `bench/workloads-app.mjs`, `bench/go-http/main.go`, `docs/performance-log.md`, `docs/PRDs/PRD-RX-26-cranelift-route-jit.md`
**Implementation:** Run equal-core benchmark vs Go `net/http` and RX-25 IR, audit stripped release `.node` size (record Cargo feature gating if >3 MiB), run `npm run check`, and trigger pre-release CI matrix tag for multi-arch verification.
- [ ] Go CPU/req beaten, binary size audited, and multi-arch CI green. proof: `npm run bench -- hello json-post validate-shape && npm run check` — covers AC-4, AC-5.
