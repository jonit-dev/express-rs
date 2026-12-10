# PRD-RX-14 — Static and Compression Throughput (≥15x Target)

**Status:** NOT STARTED
**Priority:** P2 — the FR "Static files + Gzip/Brotli ≥15x" target is open. Measured 5.99x static and 2.28x CORS + gzip (RX-03). The drop-in product works without it.
**Complexity:** 3 (LOW) — 1–5 files (+1), hot-path state in the hyper service (+2 judged); risk override: none.
**Owner:** Agent
**Depends on:** PRD-RX-13 (the `static-br` workload and the baseline numbers).

## Context

Static files and compression never enter JS (RX-03). The FR target is ≥15x RPS against `express@5.3.0` + `serve-static` + `compression`, and a win against `fulmine.js`. Today: 5.99x static, 2.28x with gzip. The cost split inside the Rust path is unmeasured. Likely suspects: compressing the same file on every request, `tokio::fs` open and `stat` per request, and one allocation per chunk.

AGENTS.md rule 3 bans response caches in benchmark routes. A cache of **compressed static file bytes keyed by path + mtime + encoding** is a different thing: `serve-static` + `compression` recompress on every request, so a fix here must stay honest. See Decisions.

## Solution

1. Profile the `static-br` workload with the `performance-loop` skill (`bench/profile-top.mjs`). Record the top 5 costs in `docs/performance-log.md`.
2. Fix the top costs in measured order. One change per A/B run on `bench/gate.sh`. Stop when the target holds or when three changes in a row give <3% each.
3. Record each kept change and its A/B number in `docs/performance-log.md`.

## Non-Goals

- Changing `express.static()` options or behavior. RX-03 tests (`test/native/static.test.mjs`) stay green unchanged.
- Any change on routes that enter JS.

## Acceptance Criteria

- [ ] AC-1 [local]: The `static-br` workload reaches ≥15x RPS against `express@5.3.0` on this machine. If it misses, the measured ceiling and the top remaining cost are recorded under `## Decisions`. proof: `npm run bench -- static-br` — Evidence: pending.
- [ ] AC-2 [local]: `static-br` RPS is higher than `fulmine.js` on the same run. proof: `npm run bench -- static-br` — Evidence: pending.
- [ ] AC-3 [local]: Static, CORS and compression behavior is unchanged on both targets. proof: `node --test test/native/` and `TARGET=express node --test test/native/` — Evidence: pending.

## Integration Ledger

Integration: unchanged — the work changes the cost of the existing RX-03 native static and compression paths, not their entry points.

## Decisions

- 2026-12-09 (agent): an encoded-bytes cache for static files (key: path, mtime, size, encoding) is allowed only if a stale-file test proves a changed file is served fresh at once. It is a file cache, not a response cache. Record the A/B with and without it, so the README can show both numbers.
- 2026-12-09 (João, architecture adopted): [dual-lane hybrid](../architecture.md). After PRD-RX-22, plain-HTTP static serving runs its socket I/O on the V8 thread (libuv lane) and its file reads and compression on Tokio (PRD-RX-23). Measure both lanes. AC-1 and AC-2 are judged on the default lane after the cutover. Expected: the 1.41x fulmine lead on 3 KB files shrinks toward 1.0x; larger and compressed files keep a lead.

## Execution Phases

#### Phase 1: Profile and fix
**Status:** NOT STARTED
**Files:** `src/native/static_files.rs`, `src/native/compress.rs`, `docs/performance-log.md`
**Implementation:** profile, fix the top costs in order, A/B each change.
- [ ] Target met or ceiling recorded, with no behavior change. proof: `npm run bench -- static-br && node --test test/native/` — covers AC-1, AC-2, AC-3.
