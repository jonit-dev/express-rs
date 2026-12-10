# Rust-Backed Express 5 — Roadmap

**Goal:** a drop-in `express@5` replacement. A Rust core (`hyper` + `tokio` + `matchit`, bridged to V8 through `napi` v3) carries the HTTP work. A thin JS shim keeps the Express 5 API. Users change one import line.

**Name:** `express-rs` (npm, free on 2026-12-09). Repo: https://github.com/jonit-dev/express-rs.

**Ownership:** agents build and decide everything. João touches one step: the npm publish OTP in RX-05.

**Rule for every phase:** a hard verification gate ends each phase. The next phase does not start on a red gate.

## PRD index

| ID | PRD | Driver | Est. effort | Depends on | Gate |
|---|---|---|---|---|---|
| RX-00 | [Repo scaffold and agent guardrails](done/PRD-RX-00-repo-scaffold-and-guardrails.md) | Agent | 15–30 min | None | ✅ DONE 2026-12-09 |
| RX-01 | [Rust↔V8 bridge and go/no-go benchmark](PRD-RX-01-rust-v8-bridge-go-no-go.md) | Agent | 2–4 h | RX-00 | 500 conns × 30 s: 0 errors, flat RSS, ≥3x Express RPS |
| RX-02 | [Express 5 shim and middleware pipeline](PRD-RX-02-express5-shim-middleware.md) | Agent | 4–8 h | RX-01 | Integration suite green |
| RX-03 | [Rust-native hot-path middleware](PRD-RX-03-rust-native-hot-path-middleware.md) | Agent | 6–12 h | RX-02 | 3 workloads benchmarked vs Express |
| RX-04 | [Express test suite grind](PRD-RX-04-express-test-suite-grind.md) | Agent (overnight loop) | 1–2 days | RX-02 (RX-03 for body/static files) | ≥85% pass on in-scope files |
| RX-05 | [Packaging, CI and launch assets](PRD-RX-05-packaging-ci-launch.md) | Agent (João: npm OTP only) | 3–6 h | RX-04 | Prebuilt install on all targets without cargo; `npm run bench` reproducible |

## Order

```
RX-00 → RX-01 ──(go/no-go)──→ RX-02 → RX-03 ─┐
                                    └──────→ RX-04 → RX-05
```

RX-04 can start after RX-02 on routing/req/res files. Body-parser and static test files wait for RX-03.

## Human touchpoints

| When | Action |
|---|---|
| RX-05 publish | João enters the npm OTP. Everything else, including the go/no-go call, is an agent decision recorded under `## Decisions` in the owning PRD. |

The source roadmap assigned human reviews at RX-00, RX-01 and RX-02/03. Each one is now a written, testable gate (pin check, honest-benchmark rules in `bench/gate.sh`, the lazy-FFI counter in RX-02 AC-5) that an agent can run.

## Risks found while writing these PRDs

- ⚠️ **Version pins are unverified.** The source roadmap pins `napi 3.16.3`, `napi-derive 3.7.2`, `napi-build 2.7.0`, `hyper 1.13.1`, `express 5.3.0`. These versions are newer than the planning agent's knowledge. RX-00 checks each one against crates.io/npm before the lock.
- ⚠️ **The Express test suite depends on `http.createServer(app)`.** `supertest` calls `request(app)`, which wraps `app` as a Node request listener. A Rust socket owner cannot be that listener. RX-04 must add a supertest adapter that boots `app.listen(0)` and passes the URL. Otherwise 0% of the suite runs.
- ⚠️ **`ultimate-express` already exists** (uWebSockets.js core, Express-compatible, claims ~5–9x). The differentiators must be HTTP/2, Rust-native middleware and a pure-npm prebuilt install. RX-05 benchmarks against it on purpose.
- ⚠️ **Per-request `ThreadsafeFunction` calls are the likely bottleneck.** RX-01 must profile the FFI boundary before it accepts a sub-3x result.
- ⚠️ **"10x–20x" is a headline, not a gate.** Only routes that never enter JS (static, CORS preflight) can reach it. The README reports measured numbers per workload.

## Location note

These PRDs moved from `rpg-api/docs/PRDs/active/rust-express/` into this repo at RX-00 (2026-12-09).
