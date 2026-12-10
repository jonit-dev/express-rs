# PRD-RX-05 — Packaging, CI and Launch Assets

**Status:** NOT STARTED
**Priority:** P2 — AC-1 (install without cargo) is required before any public launch; no launch date exists yet.
**Complexity:** 5 (MEDIUM) — 1–5 files (+1), crosses the npm release boundary (+2), external CI integration (+1), new module (+1 judged); risk override: publishing to npm is irreversible per version.
**Owner:** Agent; João enters the npm OTP only
**Depends on:** PRD-RX-04, PRD-RX-06 (README numbers come after the GC work), PRD-RX-07..RX-11 (production basics before a public launch)

## Context

If users need `cargo` to install the package, nobody tries it. `@napi-rs/cli` publishes one main package plus per-platform optional packages with prebuilt `.node` binaries. A launch also needs a 30-second reproducible benchmark and a README that leads with the import swap.

## Solution

- **Release workflow** (`.github/workflows/release.yml`, from the `napi new` template): build matrix for `linux-x64-gnu`, `linux-x64-musl`, `linux-arm64-gnu`, `linux-arm64-musl`, `darwin-arm64`, `darwin-x64`, `win32-x64-msvc`. Each job runs the RX-02 integration suite against its own binary. The publish job runs only on a version tag.
- **Benchmarks** (`benchmarks/`): `npm run bench` installs `express@5.3.0`, `ultimate-express` and our package, starts each on the same JSON route and RX-03 workloads, runs `oha`, and prints one Markdown table. Fresh payload per request (AGENTS.md rule).
- **README:** the one-line import swap first, then the benchmark chart (image generated from the table), then the compatibility pass rate from RX-04 and the skipped list link.

## Non-Goals

- FreeBSD, Windows arm64, Android targets.
- A docs site.

## Acceptance Criteria

- [ ] AC-1 [shared]: Every matrix target builds its binary and passes the RX-02 integration suite on its own runner. proof: GitHub Actions `release.yml` run on a pre-release tag — actor: agent pushes the tag — Evidence: pending.
- [ ] AC-2 [local]: In a clean container with no Rust toolchain, `npm install` of the packed tarball plus the local platform package works and serves a request. proof: `docker run --rm node:24-slim` script in `scripts/smoke-install.sh` — Evidence: pending.
- [ ] AC-3 [local]: `npm run bench` finishes in ≤60 s on this machine and prints a table with all three servers. proof: `cd benchmarks && time npm run bench` — Evidence: pending.
- [ ] AC-4 [local]: Every README code sample runs. proof: `node scripts/check-readme.mjs` (extracts and runs fenced `js` blocks) — Evidence: pending.

## Blocked on

- First npm publish (`npm publish` needs João's OTP) — unblocked by João. The agent prepares the exact command, pings João once, then verifies the registry returns 200 for every platform package.

## Decisions

- 2026-12-09 (João): agent-built end to end. The repo is public (RX-00), so hosted Actions run for free. README benchmark numbers come from this desktop, with the CPU model and `oha` flags printed under the table.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Prebuilt install | `npm install <pkg>` → optionalDependencies → `index.js` platform loader | New | AC-1, AC-2 |
| Reproducible benchmark | `npm run bench` → `benchmarks/run.mjs` | New | AC-3 |

## Execution Phases

#### Phase 1: Release workflow
**Status:** NOT STARTED
**Files:** `.github/workflows/release.yml`, `package.json`, `npm/*/package.json` (generated)
**Implementation:** napi template matrix; add the integration-suite step per target; tag-gated publish.
- [ ] Matrix green on a pre-release tag. proof: Actions run URL — covers AC-1.
- [ ] Clean-container install serves a request. proof: `scripts/smoke-install.sh` — covers AC-2.

#### Phase 2: Benchmarks and README
**Status:** NOT STARTED
**Files:** `benchmarks/package.json`, `benchmarks/run.mjs`, `README.md`, `scripts/check-readme.mjs`
**Implementation:** one command, one table; README order: swap line, chart, compat rate.
- [ ] Bench reproduces in ≤60 s. proof: `npm run bench` — covers AC-3.
- [ ] README samples run. proof: `node scripts/check-readme.mjs` — covers AC-4.
