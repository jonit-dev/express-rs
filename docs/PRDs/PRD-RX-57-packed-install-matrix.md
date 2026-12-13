# PRD-RX-57 — Test packed installs on all seven release targets

**Status:** NOT STARTED
**Priority:** P1 — catch packaging failures before RX-05 publishes
**Complexity:** 4 → MEDIUM (one to five files, build boundary and CI integration). Risk override to HIGH for release integrity.
**Depends on:** RX-05 Phase 1 preparation, RX-54 qualification
**Estimate:** 4–8 hours

## Context

[The last main run](https://github.com/jonit-dev/express-rs/actions/runs/49033323483)
built and tested seven binaries at `07f71e5`. The workflow downloads each
binary into the checkout. That can pass even if the published tarball
omits its platform dependency. [RX-05](PRD-RX-05-packaging-ci-launch.md)
AC-2 explicitly installs both tarballs on one host, which bypasses
automatic selection. A consumer installs only the root package.

| Consumer | Existing path | Required observation |
|---|---|---|
| PR → [release workflow](../../.github/workflows/release.yml) → packed artifacts | Reuse the build matrix and release assembly inputs | AC-1 checks the contents before installation |
| Node 24 app → npm install → require('express-rs') → HTTP | Reuse [smoke-install.sh](../../scripts/smoke-install.sh) assertions and retain the local Docker check | AC-2 proves which binary served the request |

## Execution phases

#### Phase 1 — Assemble the release tarballs without publishing
**Status:** NOT STARTED

- [ ] Agent [local] Add a package check that fails for a missing optional dependency, wrong version or absent binary. Exercise each failure on a temporary copy. proof: `node --test test/packed-install.test.mjs` (new).
- [ ] Agent [shared] Pack the root and seven platform packages from this run's artifacts. Use the pinned CLI's packaging logic in a disposable directory. Keep publish credentials out. proof: `release.yml` PR job logs with tarball names and versions.

#### Phase 2 — Exercise each native package from a clean consumer
**Status:** NOT STARTED

- [ ] Agent [shared] Install only the root tarball outside the checkout. Serve candidate platform tarballs from a job-local registry or equivalent isolated resolver. Allow ordinary JS dependencies. Disable install scripts and exclude checkout modules and cached bindings. proof: `release.yml` test matrix runs the smoke request on each native runner or Alpine container.
- [ ] Agent [shared] Ensure a missing expected platform artifact fails the smoke check even when a checkout binary exists. proof: `release.yml` Linux x64 test with the candidate binding withheld.

## Acceptance criteria

- [ ] AC-1 [shared] Agent verifies the packed root lists the exact seven candidate optional dependencies, contains no loose addon and each platform archive contains the matching build artifact. proof: `npm pack --json` plus manifest and binary hash checks in the PR run.
- [ ] AC-2 [shared] Agent verifies seven successful installs, each loading the expected candidate binary by path and hash, returning HTTP 200 and the expected JSON. Existing suites stay green and publish stays skipped. proof: `gh run view <run-id> --json jobs` and per-target smoke logs linked here.

## Decisions

2026-12-13 — Run on a pull request before RX-05 AC-1. Keep the tag gate
and publish behavior unchanged. Do not call `napi prepublish`, push a tag,
use npm credentials or change package pins for this rehearsal. A failed
install blocks release. Fix the packaging path and rerun all seven jobs.
