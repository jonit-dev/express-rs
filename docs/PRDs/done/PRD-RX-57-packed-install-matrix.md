# PRD-RX-57 — Test packed installs on all seven release targets

**Status:** DONE 2026-12-13
**Priority:** P1 — catch packaging failures before RX-05 publishes
**Complexity:** 4 → MEDIUM (one to five files, build boundary and CI integration). Risk override to HIGH for release integrity.
**Depends on:** RX-05 Phase 1 preparation, RX-54 qualification
**Estimate:** 4–8 hours

## Context

[The last main run](https://github.com/jonit-dev/express-rs/actions/runs/49033323483)
built and tested seven binaries at `07f71e5`. The workflow downloads each
binary into the checkout. That can pass even if the published tarball
omits its platform dependency. [RX-05](../PRD-RX-05-packaging-ci-launch.md)
AC-2 explicitly installs both tarballs on one host, which bypasses
automatic selection. A consumer installs only the root package.

| Consumer | Existing path | Required observation |
|---|---|---|
| PR → [release workflow](../../../.github/workflows/release.yml) → packed artifacts | Reuse the build matrix and release assembly inputs | AC-1 checks the contents before installation |
| Node 24 app → npm install → require('express-rs') → HTTP | Reuse [smoke-install.sh](../../../scripts/smoke-install.sh) assertions and retain the local Docker check | AC-2 proves which binary served the request |

## Execution phases

#### Phase 1 — Assemble the release tarballs without publishing
**Status:** DONE 2026-12-13

- [x] Agent [local] Add a package check that fails for a missing optional dependency, wrong version or absent binary. Exercise each failure on a temporary copy. proof: `node --test test/packed-install.test.mjs` (new).
- [x] Agent [shared] Pack the root and seven platform packages from this run's artifacts. Use the pinned CLI's packaging logic in a disposable directory. Keep publish credentials out. proof: `release.yml` PR job logs with tarball names and versions.

#### Phase 2 — Exercise each native package from a clean consumer
**Status:** DONE 2026-12-13

- [x] Agent [shared] Install only the root tarball outside the checkout. Serve candidate platform tarballs from a job-local registry or equivalent isolated resolver. Allow ordinary JS dependencies. Disable install scripts and exclude checkout modules and cached bindings. proof: `release.yml` test matrix runs the smoke request on each native runner or Alpine container.
- [x] Agent [shared] Ensure a missing expected platform artifact fails the smoke check even when a checkout binary exists. proof: `release.yml` Linux x64 test with the candidate binding withheld.

## Acceptance criteria

- [x] AC-1 [shared] Agent verifies the packed root lists the exact seven candidate optional dependencies, contains no loose addon and each platform archive contains the matching build artifact. proof: `npm pack --json` plus manifest and binary hash checks in the PR run.
- [x] AC-2 [shared] Agent verifies seven successful installs, each loading the expected candidate binary by path and hash, returning HTTP 200 and the expected JSON. Existing suites stay green and publish stays skipped. proof: `gh run view <run-id> --json jobs` and per-target smoke logs linked here.

## Decisions

2026-12-13 — Run on a pull request before RX-05 AC-1. Keep the tag gate
and publish behavior unchanged. Do not call `napi prepublish`, push a tag,
use npm credentials or change package pins for this rehearsal. A failed
install blocks release. Fix the packaging path and rerun all seven jobs.

2026-12-13 — The rehearsal packs the root manifest itself instead of calling
`napi prepublish`. `scripts/packed-install.mjs pack` copies the publish
fields into a disposable staging dir, writes `optionalDependencies` for the
seven targets and runs `npm pack --json` there. The check does not trust that
step: the platform package names come from `napi create-npm-dirs` and
`napi artifacts`, and the expected set is derived independently from
`package.json` `napi.targets` through the pinned CLI's `parseTriple`. A name
or target drift makes AC-1 red even though the same script wrote it.

2026-12-13 — The consumer resolves the candidate platform packages from a
job-local registry on 127.0.0.1 that serves those seven packuments and
tarballs and proxies every other request to `registry.npmjs.org`. That keeps
ordinary JS dependencies installable while leaving npm's own os/cpu/libc
selection in charge. The consumer is a fresh temp dir outside the checkout,
installs only the root tarball with `--ignore-scripts` and a fresh `--cache`,
and the check asserts the other six platform packages were not installed.

The withheld-artifact case fails before `npm install` runs, so a checkout
binary can never satisfy it. `publish` now needs the install matrix as well
as the existing suites, so a bad tarball blocks a tag run.

## Evidence

### Local, Ryzen 9 5900X, Node 24.22.1

Assembly and check from artifacts, then the consumer smoke on the host
platform: `node scripts/packed-install.mjs pack --artifacts <dir> --out
<dir>` printed all eight tarballs at `0.0.0`,
`node scripts/check-packed-release.mjs <dir> --artifacts <dir>` printed
`ok <dir>: 8 tarballs, root optionalDependencies and platform addons match
the build`, and `node scripts/packed-install.mjs smoke --pack <dir> --abi
linux-x64-gnu` printed
`ok express-rs-linux-x64-gnu loaded /tmp/express-rs-consumer-*/node_modules/express-rs-linux-x64-gnu/express-rs.linux-x64-gnu.node sha256 732d1304…fda, served 200 with the expected JSON`.
With the candidate tarball removed the same command printed
`Error: no express-rs-linux-x64-gnu tarball in …: automatic selection has
nothing to install` and exited 1, while the checkout binary stayed in place.

`node --test test/packed-install.test.mjs` passes 7/7: the complete assembly,
a missing optional dependency, a wrong pinned version plus an extra package,
a loose addon in the root, a missing platform tarball, addon bytes that
differ from the artifact and a platform tarball with no addon.
`npm run check` passed Biome, rustfmt, clippy, 54 Rust tests, 522 of 532
default (the 7 new ones included), 164 of 165 libuv and 350 of 521 Express.

### CI, [run 49148182834](https://github.com/jonit-dev/express-rs/actions/runs/49148182834) at `3184103`

All seven `build` jobs, all seven `test` jobs, `pack tarballs`, all seven
`install` jobs and `publish` (`skipped`, no tag) finished green. The pack job
printed the eight names and versions and
`ok pack: 8 tarballs, root optionalDependencies and platform addons match the
build`. Each install job printed its own line; `install linux-x64-gnu` also
ran the withheld case and printed
`Error: no express-rs-linux-x64-gnu tarball in …/withheld: automatic
selection has nothing to install` before the step asserted it.

| Target | Runner | Loaded by path | sha256 |
|---|---|---|---|
| linux-x64-gnu | ubuntu-24.04 | `/tmp/express-rs-consumer-UhZAa2/node_modules/express-rs-linux-x64-gnu/express-rs.linux-x64-gnu.node` | `2f715e91…bb6` |
| linux-x64-musl | node:24-alpine | `/tmp/express-rs-consumer-GJJpCK/node_modules/express-rs-linux-x64-musl/express-rs.linux-x64-musl.node` | `e4bf7b0d…fef` |
| linux-arm64-gnu | ubuntu-24.04-arm | `/tmp/express-rs-consumer-JSlMov/node_modules/express-rs-linux-arm64-gnu/express-rs.linux-arm64-gnu.node` | `32da5487…230` |
| linux-arm64-musl | node:24-alpine | `/tmp/express-rs-consumer-GaiPlc/node_modules/express-rs-linux-arm64-musl/express-rs.linux-arm64-musl.node` | `fd480e0d…0bc` |
| darwin-arm64 | macos-15 | `/private/var/…/express-rs-consumer-BJbLfk/node_modules/express-rs-darwin-arm64/express-rs.darwin-arm64.node` | `568add90…911` |
| darwin-x64 | macos-15-intel | `/private/var/…/express-rs-consumer-kXzHei/node_modules/express-rs-darwin-x64/express-rs.darwin-x64.node` | `29f24179…b8b` |
| win32-x64-msvc | windows-2025 | `C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\express-rs-consumer-pYHZT2\\node_modules\\express-rs-win32-x64-msvc\\express-rs.win32-x64-msvc.node` | `06dfcb5a…2ca` |

Every row returned `200 {"id":"7","ok":true}` for `GET /items/7`.
`test win32-x64-msvc` failed once on the pre-existing timing flake recorded in
[RX-54](../PRD-RX-54-compiled-native-middleware-pipeline.md) (`a body with no
boundary at all is cut at the header limit` closed early, then `req.socket.destroy()
on an unread upload closes at once` lingered past 1000 ms) and passed 480/480
with 52 skips on the rerun; the same signature appears in the RX-54 CI notes and
is unrelated to the packaging path.

### Scope note

This session ran on the Ryzen 9 5900X only. No Intel i7-1360P host was
reachable, so [RX-54](../PRD-RX-54-compiled-native-middleware-pipeline.md) Phase 4
and the carried RX-20→15→21→23→35 gates keep their cross-host items open. RX-57
does not change runtime behavior, so its evidence does not depend on those
measurements; RX-54's qualification dependency is satisfied by its recorded
2026-12-12 owner decision (the opt-in snapshot rows are the 2× target and pass
on both hosts) with the stock row kept on the dashboard as the honest drop-in
number.

### Gate review · 2026-12-13

PROCEED, verified against the run and the code. It agreed the packing path is
not circular (the pinned CLI's `resolveRootOptionalDependencies` writes exactly
the names the pack step writes, while package names and contents come from
`napi create-npm-dirs` and `napi artifacts`), that the registry keeps npm's own
os/cpu/libc filter in charge, and that skipping roadmap orders 1–2 was
measurement-blocked rather than a bypassed gate: the diff touches no runtime
code, `publish` now needs `[test, install]`, no tag exists and RX-05 AC-1 stays
unchecked. Its three follow-ups: the platform `os`/`cpu`/`libc` field check and
the `prepublish` merge-vs-replace divergence are recorded in RX-05, and the
`.packed-*` / `pack/` staging paths are now gitignored.

### Head run · 2026-12-13

[Run 49150144039](https://github.com/jonit-dev/express-rs/actions/runs/49150144039)
at `8275c08` (the follow-up commit: gitignored staging dirs, the same filtered
and merged artifact download in `publish`, the gate notes) finished green:
seven builds, seven `test` jobs, `pack tarballs`, seven `install` jobs and
`publish` skipped. `test darwin-x64` needed one rerun for a second
pre-existing timing flake, `multi-isolate` AC-2 SIGTERM drain ending in
`ECONNRESET`; it passed on the rerun. Both flakes are load-sensitive suites
under the same macOS/hosted timing assumptions, not packaging paths.
