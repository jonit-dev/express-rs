# PRD-RX-00 — Repo Scaffold and Agent Guardrails

**Status:** DONE (2026-12-09)
**Priority:** P1 — every later PRD needs the pinned crate graph and the `AGENTS.md` rules from AC-1..AC-4.
**Complexity:** 3 (LOW) — new module (+2), 1–5 files (+1); risk override: none.
**Owner:** Agent
**Depends on:** None

## Context

A new project: a Rust-backed, drop-in replacement for `express@5`. No repo exists yet. Agents tend to write `napi` v2 syntax from stale training data, to hydrate every header into JS objects eagerly, and to cheat on benchmarks with static responses. This PRD locks the toolchain and writes those three rules into the agent context file before any agent writes code.

Local toolchain (checked 2026-12-09): `cargo 1.96.0`, `rustc 1.96.0`, `node v24.22.1`. `oha` and `wrk` are not installed.

## Solution

1. Scaffold with `@napi-rs/cli` (`napi new`), crate type `cdylib`.
2. Pin exact versions in `Cargo.toml` and `package.json`. Verify each one exists before the lock.
3. Write `AGENTS.md` (with `CLAUDE.md` as a symlink to it) with three rules:
   - **napi v3 only.** Paste a short, compiling snippet of v3 `ThreadsafeFunction` and `#[napi(catch_unwind)]` usage, copied from the official napi.rs v3 docs, not from memory.
   - **Lazy FFI only.** JS gets an opaque Rust request handle. Headers, cookies and query fields cross the boundary only when JS reads them.
   - **No benchmark cheating.** Every benchmark route parses and serializes a fresh payload. No pre-allocated static response bodies.
4. Install `oha` (`cargo install oha`) for RX-01.

Target pins from the source roadmap (verify, then adjust to the real latest compatible version):

| Package | Pin |
|---|---|
| `napi` | 3.16.3 |
| `napi-derive` | 3.7.2 |
| `napi-build` | 2.7.0 |
| `hyper` | 1.13.1 (+ `hyper-util`, `http-body-util`) |
| `tokio` | latest 1.x, `rt-multi-thread` |
| `matchit` | latest |
| `express` (dev, comparison) | 5.3.0 |

## Non-Goals

- Any server code. RX-01 starts the code.
- CI. RX-05 owns CI.

## Acceptance Criteria

- [x] AC-0 [local]: The chosen npm name is free and the public repo exists. proof: `npm view <name>` → 404 and `gh repo view <owner>/<repo>` — Evidence: 2026-12-09 `npm view express-rs` → E404; `gh repo view jonit-dev/express-rs` → visibility PUBLIC.
- [x] AC-1 [local]: Every pinned crate and npm version resolves. proof: `cargo update --dry-run && cargo tree --depth 1` plus `npm view express@5.3.0 version` — Evidence: 2026-12-09 `cargo tree --depth 1` → napi 3.17.0, napi-derive 3.8.0, napi-build 2.7.0, hyper 1.13.1, hyper-util 0.1.22, http-body-util 0.1.5, tokio 1.54.1, matchit 0.9.2; `npm view express@5.3.0 version` → 5.3.0.
- [x] AC-2 [local]: The scaffold builds a `.node` addon that Node loads. proof: `npx napi build --platform && node -e "require('./index.js')"` — Evidence: 2026-12-09 built `express-rs.linux-x64-gnu.node`; `require` lists `panic`, `callWithReturn`, `callThreadsafeFunction`.
- [x] AC-3 [local]: The `AGENTS.md` napi v3 snippet compiles as written. proof: copy the snippet into `src/lib.rs` (or a `examples/` file), run `cargo build` — Evidence: 2026-12-09 snippet = `src/lib.rs`; builds; `panic()` throws JS error `Don't panic` (caught); `callWithReturn` prints `ret: Ok(101)`.
- [x] AC-4 [local]: `oha` runs on this machine. proof: `oha --version` — Evidence: 2026-12-09 `oha 1.17.0`.

## Decisions

- 2026-12-09 (João): agents build and decide this project end to end; João only enters the npm OTP at release. The agent picks the npm name (free: `npm view <name>` returns 404) and creates a **public** GitHub repo under the account `gh auth status` reports (public = free Actions minutes for RX-05). Record the chosen name and repo URL here.
- 2026-12-09 (agent): pins moved to latest stable, same major: `napi` 3.16.3 → 3.17.0, `napi-derive` 3.7.2 → 3.8.0. Others resolved as given. All crates pinned with `=`.
- 2026-12-09 (agent): hand-written scaffold instead of `napi new`. `napi new` 3.12.0 prompts interactively even with flags and forces yarn 4 + ava. RX-05 writes `release.yml` from the napi docs.
- 2026-12-09 (agent): npm name `express-rs` (free, E404). Repo https://github.com/jonit-dev/express-rs (public, account `jonit-dev`). Local checkout `~/projects/express-rs` (João pre-created that empty folder, so the name follows it).

## Integration Ledger

Integration: unchanged — scaffold only; no consumer path exists yet.

## Execution Phases

#### Phase 1: Scaffold and pins
**Status:** DONE
**Files:** `Cargo.toml`, `package.json`, `build.rs`, `src/lib.rs`, `index.js`/`index.d.ts` (generated)
**Implementation:** `napi new`; set exact pins; record any pin that did not resolve and the substitute under `## Decisions`.
- [x] Name reserved and repo created. proof: AC-0 commands — covers AC-0.
- [x] Scaffold builds and loads with verified pins. proof: AC-1 + AC-2 commands — covers AC-1, AC-2.

#### Phase 2: Agent guardrails
**Status:** DONE
**Files:** `AGENTS.md`, `CLAUDE.md` (symlink)
**Implementation:** write the three rules; keep the file under 80 lines; move this `docs/PRDs/` folder into the new repo.
- [x] `AGENTS.md` snippet compiles against the pinned `napi`. proof: AC-3 command — covers AC-3.
- [x] `oha` installed for the RX-01 gate. proof: AC-4 command — covers AC-4.
