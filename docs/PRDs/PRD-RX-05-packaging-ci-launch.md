# PRD-RX-05 — Packaging, CI and Launch Assets

**Status:** IN PROGRESS — Phase 1 prep done, Phase 2 README/checker and AC-3 done (2026-12-10); AC-1 and npm publish PARKED for João (pre-release tag + npm OTP)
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

- [ ] AC-1 [shared]: Every matrix target builds its binary and passes the RX-02 integration suite on its own runner. proof: GitHub Actions `release.yml` run on a pre-release tag — actor: agent pushes the tag only after RX-57 passes and João explicitly authorizes publication — Evidence: pending.
- [x] AC-2 [local]: In a clean container with no Rust toolchain, `npm install` of the packed tarball plus the local platform package works and serves a request. proof: `docker run --rm node:24-slim` script in `scripts/smoke-install.sh` — Evidence: 2026-12-09, `scripts/smoke-install.sh` on linux-x64-gnu: release build, `npm pack` of `express-rs` + `express-rs-linux-x64-gnu` (0.0.0), `npm install` of both tarballs in `node:24-slim` (script asserts no cargo/rustc), `app.get('/')` + `fetch` returned `200 {"ok":true}`; temp dir removed on exit.
- [x] AC-3 [local]: `npm run bench` finishes in ≤60 s on this machine and prints a table with all three servers. proof: `time npm run bench` — Evidence: 2026-12-10, `time npm run bench` (`RUNS=1 DUR=4 RECORD=0 bash bench/workloads.sh hello api`, release binary `3.1M`, `LANE=auto`, load 8.1) finished in `41.116 s` (`real 0m41.116s`, exit 0), printing all three servers (`hello`: `23379 / 53784 / 95297`, 2.30x express; `api`: `10295 / 28849 / 21652`, 2.80x express / 1.33x fulmine) without overwriting `bench/results/`. Full suite moved to `npm run bench:full`.
- [x] AC-4 [local]: Every README code sample runs. proof: `node scripts/check-readme.mjs` (extracts and runs fenced `js` blocks) — Evidence: 2026-12-10, `npm run check:readme` on `README.md`: `ok block 1/3 (README.md:7)`, `ok block 2/3 (README.md:23)`, `ok block 3/3 (README.md:53)`, exit 0. Red first: on a copy of the README with `express.json()` changed to `express.jsno()` and a block that calls `express().listen(0)` and never closes, the checker printed `FAIL block 3/4` (`TypeError: express.jsno is not a function`) and `FAIL block 4/4` (`timed out after 20000 ms (close the server?)`), exit 1. The copy and its temp dirs were removed.

## Blocked on

- First npm publish (`npm publish` needs João's OTP) — unblocked by João. The agent prepares the exact command, pings João once, then verifies the registry returns 200 for every platform package.

## Decisions

- 2026-12-13 — Run [RX-57](done/PRD-RX-57-packed-install-matrix.md) before AC-1. A matching pre-release tag can publish to npm under `next`. Use a PR for the install rehearsal. Keep the tagged run pending until release authorization.

- 2026-12-13 — RX-57 passed on a pull request: seven packed installs on seven runners, publish skipped ([run 49148182834](https://github.com/jonit-dev/express-rs/actions/runs/49148182834)). The precondition on AC-1 is met. AC-1 still waits for João's explicit release authorization, so no tag has been pushed.

- 2026-12-13 (gate review) — Two RX-57 follow-ups to carry into AC-1. (a) `scripts/check-packed-release.mjs` verifies packed contents and artifact bytes but not each platform package's `os`/`cpu`/`libc` fields; automatic selection is currently proven empirically by the seven runner installs. Add the structural field check there rather than assuming the CLI's manifest stays right. (b) `napi prepublish` merges into existing `optionalDependencies`, while the RX-57 rehearsal replaces them and rejects any non-platform entry. `package.json` declares none today, so this is latent: if the package ever gains a real optional dependency, change the pack step to merge so AC-1 does not go false-red.

- 2026-12-09 (João): agent-built end to end. The repo is public (RX-00), so hosted Actions run for free. README benchmark numbers come from this desktop, with the CPU model and `oha` flags printed under the table.

- 2026-12-09 (Phase 1 prep): `npm/*` platform dirs are NOT committed. `napi create-npm-dirs` generates them in the publish job, `napi artifacts` fills them, and `napi prepublish` writes the root `optionalDependencies` at publish time (read in `@napi-rs/cli` 3.12.0 source; `create-npm-dirs`, `artifacts` and `prepublish --dry-run` ran locally). Committing them would pin `0.0.0` optional dependencies that are not on the registry. `package.json` `napi.targets` already lists the 7 targets, so `package.json` is unchanged.
- 2026-12-09: `release.yml` is build matrix (7 targets) -> test matrix (each binary runs on a runner or container that can execute it: macOS and Windows native, arm64 on `ubuntu-24.04-arm`, musl in `node:24-alpine`) -> publish (push of a `v*` tag only). gnu Linux targets use `--use-napi-cross` (glibc 2.17 sysroot, so the binaries load on old distros); musl targets use `-x` (zig). Per target the test job runs `test/bridge.test.mjs`, `test/integration/*` and `test/native/*` against the built binary (the `TARGET=express` run needs no binary and stays in `npm run check`). The Linux x64 gnu test job also runs `scripts/compat-report.mjs` and fails under 1259 passes. Actions are pinned by commit SHA with the version in a comment. Rust is pinned to 1.96.0 through `rustup`.
- 2026-12-09: the publish job refuses to run when the tag differs from the `package.json` version, and sets `NPM_CONFIG_TAG=next` for a tag that contains `-` (pre-release), so a pre-release never takes `latest`. Release notes on GitHub are off (`--no-gh-release`). npm provenance is off (needs `id-token` and an exact `repository` URL match); add it once the first publish works.
- 2026-12-09: unverified until AC-1: the cross builds (`--use-napi-cross`, `-x`), the arm64, Intel macOS, Windows and alpine-container jobs, and the publish job have not run on GitHub. Runner labels `macos-15-intel`, `ubuntu-24.04-arm` and `windows-2025` are from memory of the hosted-runner list.
- 2026-12-10 (agent, Phase 2): npm name is `express-rs` (RX-00 decision and `package.json`), not `rust-express`. The README uses `express-rs`.
- 2026-12-10 (agent, Phase 2): the README benchmark table is the official `bed6917` run (`bench/results/20261210-060703-workloads-bed6917.json`, the tokio lane, recorded with a dirty tree and printed as such). It replaces the older `ae6b686` table (no raw JSON in `bench/results`). The README has no CORS + gzip + JSON row: the only `api` rows are `9004ee1` smoke runs, not official. The `json-post@1c` row carries a `PLACEHOLDER ... refreshed after RX-22` line. The chart image from the Solution section is not built: the table is the README's evidence.
- 2026-12-10 (agent, Phase 2): `scripts/check-readme.mjs [file]` runs each fenced `js` block in its own `node` process with a 20 s timeout, in a temp dir where `node_modules/express-rs` is a symlink to this checkout. It does not close servers for the sample: a block must listen on port 0 and close itself, or it fails as timed out. It checks the exit code only. Samples print their status, but the checker does not assert on it.
- 2026-12-10 (agent, Phase 2): known differences listed in the README come from PRD decisions: 204 without `Content-Length: 0` (RX-03, RX-21), timeouts without 408 and `requestTimeout` clock and `setTimeout()` no-op (RX-09), same-tick `write()`+`end()` sent unchunked (RX-08), compression gap for `res.write` under the threshold (RX-03). The RX-09 h2c note is left out because HTTP/2 does not ship yet.
- 2026-12-10 (agent, D14 / AC-3): the full `bench/workloads.sh` suite takes ~21m25s (including `sse-10k` and `alpine-install`). Kept the full suite as `npm run bench:full`, added `RECORD=${RECORD:-1}` to `bench/workloads.sh` so quick runs do not overwrite `bench/results/*.json` (preserving the dashboard's official run), and set `npm run bench` to `RUNS=1 DUR=4 RECORD=0 bash bench/workloads.sh hello api` (41.1 s, all three servers, zero errors). Refreshed `README.md` with the post-RX-22 `ba4ab74` official numbers (`json-post@1c` 1.21x express, min workload 1.09x express) and updated the reproduce line.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Prebuilt install | `npm install <pkg>` → optionalDependencies → `index.js` platform loader | New | AC-1, AC-2 |
| Reproducible benchmark | `npm run bench` (<=60 s quick) / `npm run bench:full` → `bench/workloads.sh` (RX-13) | Owned by RX-13 | AC-3 |

## Execution Phases

#### Phase 1: Release workflow
**Status:** PREP DONE (workflow, package config and smoke script written; AC-1 waits for a pushed pre-release tag)
**Files:** `.github/workflows/release.yml`, `package.json`, `npm/*/package.json` (generated)
**Implementation:** napi template matrix; add the integration-suite step per target; tag-gated publish.
- [ ] Matrix green on a pre-release tag. proof: Actions run URL — covers AC-1.
- [x] Clean-container install serves a request. proof: `scripts/smoke-install.sh` — covers AC-2. Evidence: see AC-2.
- [x] Workflow file validates. proof: `docker run rhysd/actionlint:latest release.yml` exit 0 on 2026-12-09 (actionlint is not installed locally, so it ran from its Docker image; a deliberately bad copy was rejected, so the check bites).

#### Phase 2: Benchmarks and README
**Status:** README AND CHECKER DONE (2026-12-10, branch rx05-readme); AC-3 timing waits for the lead after RX-22
**Files:** `README.md`, `scripts/check-readme.mjs`, `package.json` (`check:readme`) (the bench suite comes from RX-13)
**Implementation:** one command, one table; README order: swap line, install, use, native vs real Express, compatibility, platforms, benchmarks, limitations.
- [x] Bench reproduces in ≤60 s. proof: `npm run bench` — covers AC-3. Evidence: 41.116 s (see AC-3).
- [x] README samples run. proof: `node scripts/check-readme.mjs` — covers AC-4. Evidence: see AC-4.


## Follow-ups

- Packed-release check now validates the structural fields too: each platform tarball's `os` and `cpu` must match its ABI triple, a `libc` that is present must be the right one (`@napi-rs/cli` writes only `os`/`cpu`), and the root package must declare none of the three. A musl tarball labelled glibc would otherwise install on the wrong machines. Covered by a fixture case in `test/packed-install.test.mjs`.
- A handler that sets `transfer-encoding` itself gets no reply at all on express-rs (the reply writer emits
  `content-length` beside it, so the connection closes unframed); Express answers `200` chunked. Found while
  gating RX-25, present on the V8 path, so it is a drop-in break for anyone doing manual chunking. Repro in
  RX-25's header rules section; decide whether the launch needs it fixed or documented.
