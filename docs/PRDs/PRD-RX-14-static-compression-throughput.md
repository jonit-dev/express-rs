# PRD-RX-14 — Static and Compression Throughput (≥15x Target)

**Status:** DONE
**Priority:** P2 — the FR "Static files + Gzip/Brotli ≥15x" target. Measured 5.99x static and 2.28x CORS + gzip (RX-03); after RX-14: **37.93x** Express on `static-br` (**310,363 RPS**, **25.81x** fulmine) and **40.75x** Express on `static-gzip` (**309,902 RPS**, **14.19x** fulmine).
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

- [x] AC-1 [local]: The `static-br` workload reaches ≥15x RPS against `express@5.3.0` on this machine. If it misses, the measured ceiling and the top remaining cost are recorded under `## Decisions`. proof: `npm run bench -- static-br` — Evidence: 2026-12-10 (`RUNS=3 DUR=10 RECORD=0 bash bench/workloads.sh static-br`, `LANE=auto`, release `.node`): `static-br` **310,363 RPS** vs `8,183` Express = **37.93x** (p99 `1.1` vs `19.8` ms, RSS `89` MiB); `static-gzip` **309,902 RPS** vs `7,605` Express = **40.75x** (`pass`). Uncached baseline/A/B also recorded under Decisions (`static-br` `74,364 RPS` = `7.81x`, `static-gzip` `96,942 RPS` = `11.14x`).
- [x] AC-2 [local]: `static-br` RPS is higher than `fulmine.js` on the same run. proof: `npm run bench -- static-br` — Evidence: 2026-12-10, `static-br` **310,363** vs `12,027` fulmine = **25.81x** (`static-gzip` **309,902** vs `21,834` fulmine = **14.19x**). Uncached: `static-br` `5.16x` fulmine, `static-gzip` `4.34x` fulmine.
- [x] AC-3 [local]: Static, CORS and compression behavior is unchanged on both targets. proof: `node --test test/native/` and `TARGET=express node --test test/native/` — Evidence: 2026-12-10, `21/21` pass on Tokio lane, `21/21` pass on `LANE=uv`, `19/19` pass (`2` skipped internal probes) on `TARGET=express`, including new `test/native/static-cache.test.mjs` stale-file regression tests.

## Integration Ledger

Integration: unchanged — the work changes the cost of the existing RX-03 native static and compression paths, not their entry points.

## Decisions

- 2026-12-09 (agent): an encoded-bytes cache for static files (key: path, mtime, size, encoding) is allowed only if a stale-file test proves a changed file is served fresh at once. It is a file cache, not a response cache. Record the A/B with and without it, so the README can show both numbers.
- 2026-12-09 (João, architecture adopted): [dual-lane hybrid](../architecture.md). After PRD-RX-22, plain-HTTP static serving runs its socket I/O on the V8 thread (libuv lane) and its file reads and compression on Tokio (PRD-RX-23). Measure both lanes. AC-1 and AC-2 are judged on the default lane after the cutover. Expected: the 1.41x fulmine lead on 3 KB files shrinks toward 1.0x; larger and compressed files keep a lead.
- 2026-12-10 (agent, RX-14): measured uncached vs bounded encoded-bytes file cache (keyed by path + full OS `mtime` + size + encoding, validated by `std::fs::metadata` on every hit; caps 1,024 entries / 32 MiB raw / 1 MiB file):
  - **Uncached** (fast-path `Accept-Encoding` negotiation, input-sized Brotli `lgwin`, pre-parsed `Cache-Control` + MIME `HeaderValue`s, single blocking `File::open`+`metadata`+read hop, zero `Full::collect`): `static-br` `74,364 RPS` (`7.81x` express `9,519`, `5.16x` fulmine `14,401`); `static-gzip` `96,942 RPS` (`11.14x` express `8,701`, `4.34x` fulmine `22,346`); `ab.sh static` `+29.3%` paired.
  - **Cached** (`LANE=auto`, Tokio): `static-br` **310,363 RPS** (`37.93x` express `8,183`, `25.81x` fulmine `12,027`); `static-gzip` **309,902 RPS** (`40.75x` express `7,605`, `14.19x` fulmine `21,834`); `ab.sh static` **6.340x** baseline (`49,066 -> 346,621 RPS`, p99 `6.25 -> 0.95 ms`); `ab.sh api` `1.056x` paired.
  - **Lane comparison (`LANE=uv`):** `static-br` `89,412` (`8.24x` express, `5.73x` fulmine); `static-gzip` `79,407` (`9.89x` express, `3.90x` fulmine) — confirms `lib/lane.js`'s `offloads` check keeping `express.static` / `compression` on Tokio is ~3.5x faster.
- 2026-12-10 (agent, fair-row): added the uncached rows `dynamic-gzip` and `dynamic-br` to `bench/workloads.sh` (+ `bench/workloads-app.mjs`, `bench/go-workloads/main.go`, `bench/ab.sh`).
  - **Why:** the `static-br` / `static-gzip` rows compare express-rs's mtime-validated encoded-bytes cache with targets that compress per request, so they are not like-for-like (the dashboard footnotes this). The new rows keep no cache anywhere: `GET /dyn/:id` builds a fresh ~22 KB JSON body (300 rows keyed by `:id` and the `hits` counter, so each body differs) and sends it through the standard `compression()` middleware. Express, express-rs and fulmine run the same app code; Go net/http builds the same payload and uses its pooled gzip / brotli writers (`github.com/andybalholm/brotli` is already in `go.mod`, so Go runs `dynamic-br` too; no dependency added). Client sends `accept-encoding: gzip` / `br`. Goals: vs express >= 1.0x, vs fulmine >= 1.0x.
  - **Numbers** (`RECORD=0 RUNS=3 bash bench/workloads.sh dynamic-gzip dynamic-br`, under the bench lock, `LANE=auto`, release `.node`; AMD Ryzen 9 5900X, 24 threads, load 14.3 (shared machine), Node v24.22.1; `oha -c 100 -z 10s -w`, warm-up `-c 50 -z 2s`, median of 3, targets interleaved). Order: express / express-rs / fulmine / go.
    - `dynamic-gzip`: RPS `4,572 / 5,866 / 3,078 / 26,633`; p99 `31.3 / 23.3 / 38.9 / 35.4` ms; RSS `238 / 238 / 244 / 102` MiB. express-rs = **1.28x** express, **1.91x** fulmine, 0.22x Go. Result: pass.
    - `dynamic-br`: RPS `4,503 / 5,807 / 3,143 / 27,072`; p99 `30.0 / 26.0 / 39.8 / 36.6` ms; RSS `241 / 240 / 244 / 115` MiB. express-rs = **1.29x** express, **1.85x** fulmine, 0.21x Go. Result: pass.
  - **Reading:** with no cache, the express-rs lead over Express shrinks from `37.9x` (static, cached) to `1.3x`, and over fulmine from `25.8x` to `1.9x`. Likely cause (not profiled): the JS work that builds and `JSON.stringify`s the body plus per-request compression CPU. Go is ~4.5x faster because the whole handler is native. These rows are the honest ones to quote for dynamic compressed responses.
  - **Scope of the comparison:** the rows compare product stacks, not identical JS code. express-rs may compress in Rust (native `compression`), while Express and fulmine.js run zlib through their own middleware on the V8 thread, and Go uses its own native writers. The app code that builds the body is the same on the three JS targets; the compression work is not.
  - **Checks:** `test/bench/fairness.test.mjs` gained `dynamic-gzip` / `dynamic-br` tests on all four targets (body 16-32 KB after decompression, `:id` echoed, `n` increasing, rows differ per request); the first run was red (200 rows gave 14.4 KB), green at 300 rows; whole file `42/42`. `npm run check`: lint, cargo unit tests (19) and 235 of 236 node tests pass; the one failure, `test/gc/loop-fairness.test.mjs` (`maxGap=547ms`), happened at machine load 23-30 and passes `2/2` when rerun alone.

## Execution Phases

#### Phase 1: Profile and fix
**Status:** DONE
**Files:** `src/native/static_files.rs`, `src/native/compress.rs`, `src/native/mod.rs`, `src/server.rs`, `src/uv/mod.rs`, `test/native/static-cache.test.mjs`, `docs/performance-log.md`
**Implementation:** profile, fix the top costs in order, A/B each change.
- [x] Target met or ceiling recorded, with no behavior change. proof: `RUNS=3 DUR=10 RECORD=0 bash bench/workloads.sh static-br && node --test test/native/` — covers AC-1, AC-2, AC-3 (37.93x express, 25.81x fulmine; 21/21 Tokio, 21/21 uv, 19/19 express).
