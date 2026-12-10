# PRD-RX-05 — Packaging, CI and Launch Assets

**Status:** NOT STARTED
**Priority:** P2 — AC-1 (install without cargo) is required before any public launch; no launch date exists yet.
**Complexity:** 5 (MEDIUM) — 1–5 files (+1), crosses the npm release boundary (+2), external CI integration (+1), new module (+1 judged); risk override: publishing to npm is irreversible per version.
**Owner:** Agent; João enters the npm OTP only
**Depends on:** PRD-RX-04, PRD-RX-07..RX-11 (production basics before a public launch), PRD-RX-13 (benchmark suite), PRD-RX-22 (launch after the libuv lane cutover, so the first published numbers beat or match `fulmine.js`; on an RX-21 no-go, after PRD-RX-23 Phase 1). Changed 2026-12-09 for the beat-fulmine goal; RX-06 slab work no longer gates launch.

## Context

If users need `cargo` to install the package, nobody tries it. `@napi-rs/cli` publishes one main package plus per-platform optional packages with prebuilt `.node` binaries. A launch also needs a 30-second reproducible benchmark and a README that leads with the import swap.

## Solution

- **Release workflow** (`.github/workflows/release.yml`, from the `napi new` template): build matrix for `linux-x64-gnu`, `linux-x64-musl`, `linux-arm64-gnu`, `linux-arm64-musl`, `darwin-arm64`, `darwin-x64`, `win32-x64-msvc`. Each job runs the RX-02 integration suite against its own binary. The publish job runs only on a version tag.
- **Benchmarks:** owned by [PRD-RX-13](PRD-RX-13-positioning-benchmark-suite.md) since 2026-12-09. `npm run bench` runs its suite (`express@5.3.0`, `fulmine.js`, express-rs). AC-3 here only checks the run time. Fresh payload per request (AGENTS.md rule).
- **README:** the one-line import swap first, then the benchmark chart (image generated from the table), then the compatibility pass rate from RX-04 and the skipped list link.

## Non-Goals

- FreeBSD, Windows arm64, Android targets.
- A docs site.

## Acceptance Criteria

- [ ] AC-1 [shared]: Every matrix target builds its binary and passes the RX-02 integration suite on its own runner. proof: GitHub Actions `release.yml` run on a pre-release tag — actor: agent pushes the tag — Evidence: pending.
- [x] AC-2 [local]: In a clean container with no Rust toolchain, `npm install` of the packed tarball plus the local platform package works and serves a request. proof: `docker run --rm node:24-slim` script in `scripts/smoke-install.sh` — Evidence: 2026-12-09, `scripts/smoke-install.sh` on linux-x64-gnu: release build, `npm pack` of `express-rs` + `express-rs-linux-x64-gnu` (0.0.0), `npm install` of both tarballs in `node:24-slim` (script asserts no cargo/rustc), `app.get('/')` + `fetch` returned `200 {"ok":true}`; temp dir removed on exit.
- [ ] AC-3 [local]: `npm run bench` finishes in ≤60 s on this machine and prints a table with all three servers. proof: `cd benchmarks && time npm run bench` — Evidence: pending.
- [ ] AC-4 [local]: Every README code sample runs. proof: `node scripts/check-readme.mjs` (extracts and runs fenced `js` blocks) — Evidence: pending.

## Blocked on

- First npm publish (`npm publish` needs João's OTP) — unblocked by João. The agent prepares the exact command, pings João once, then verifies the registry returns 200 for every platform package.

## Decisions

- 2026-12-09 (João): agent-built end to end. The repo is public (RX-00), so hosted Actions run for free. README benchmark numbers come from this desktop, with the CPU model and `oha` flags printed under the table.

- 2026-12-09 (Phase 1 prep): `npm/*` platform dirs are NOT committed. `napi create-npm-dirs` generates them in the publish job, `napi artifacts` fills them, and `napi prepublish` writes the root `optionalDependencies` at publish time (read in `@napi-rs/cli` 3.12.0 source; `create-npm-dirs`, `artifacts` and `prepublish --dry-run` ran locally). Committing them would pin `0.0.0` optional dependencies that are not on the registry. `package.json` `napi.targets` already lists the 7 targets, so `package.json` is unchanged.
- 2026-12-09: `release.yml` is build matrix (7 targets) -> test matrix (each binary runs on a runner or container that can execute it: macOS and Windows native, arm64 on `ubuntu-24.04-arm`, musl in `node:24-alpine`) -> publish (push of a `v*` tag only). gnu Linux targets use `--use-napi-cross` (glibc 2.17 sysroot, so the binaries load on old distros); musl targets use `-x` (zig). Per target the test job runs `test/bridge.test.mjs`, `test/integration/*` and `test/native/*` against the built binary (the `TARGET=express` run needs no binary and stays in `npm run check`). The Linux x64 gnu test job also runs `scripts/compat-report.mjs` and fails under 1259 passes. Actions are pinned by commit SHA with the version in a comment. Rust is pinned to 1.96.0 through `rustup`.
- 2026-12-09: the publish job refuses to run when the tag differs from the `package.json` version, and sets `NPM_CONFIG_TAG=next` for a tag that contains `-` (pre-release), so a pre-release never takes `latest`. Release notes on GitHub are off (`--no-gh-release`). npm provenance is off (needs `id-token` and an exact `repository` URL match); add it once the first publish works.
- 2026-12-09: unverified until AC-1: the cross builds (`--use-napi-cross`, `-x`), the arm64, Intel macOS, Windows and alpine-container jobs, and the publish job have not run on GitHub. Runner labels `macos-15-intel`, `ubuntu-24.04-arm` and `windows-2025` are from memory of the hosted-runner list.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Prebuilt install | `npm install <pkg>` → optionalDependencies → `index.js` platform loader | New | AC-1, AC-2 |
| Reproducible benchmark | `npm run bench` → `bench/workloads.sh` (RX-13) | Owned by RX-13 | AC-3 |

## Execution Phases

#### Phase 1: Release workflow
**Status:** PREP DONE (workflow, package config and smoke script written; AC-1 waits for a pushed pre-release tag)
**Files:** `.github/workflows/release.yml`, `package.json`, `npm/*/package.json` (generated)
**Implementation:** napi template matrix; add the integration-suite step per target; tag-gated publish.
- [ ] Matrix green on a pre-release tag. proof: Actions run URL — covers AC-1.
- [x] Clean-container install serves a request. proof: `scripts/smoke-install.sh` — covers AC-2. Evidence: see AC-2.
- [x] Workflow file validates. proof: `docker run rhysd/actionlint:latest release.yml` exit 0 on 2026-12-09 (actionlint is not installed locally, so it ran from its Docker image; a deliberately bad copy was rejected, so the check bites).

#### Phase 2: Benchmarks and README
**Status:** NOT STARTED
**Files:** `README.md`, `scripts/check-readme.mjs` (the bench suite comes from RX-13)
**Implementation:** one command, one table; README order: swap line, chart, compat rate.
- [ ] Bench reproduces in ≤60 s. proof: `npm run bench` — covers AC-3.
- [ ] README samples run. proof: `node scripts/check-readme.mjs` — covers AC-4.
