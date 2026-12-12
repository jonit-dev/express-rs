# PRD-RX-32 — json-post and api rows vs fulmine.js

**Status:** DONE 2026-12-11. RX-32 throughput criteria passed on the desktop. Higher handoff targets and cross-host variability are recorded below.
**Priority:** P1 — owner goal (João, 2026-12-10): "win on fulmine.js on benchmarks". These rows were items 1-3 of the "Fix next" list: json-post@1c 0.34x, json-post@4c 0.63x, api 1.38x of fulmine.
**Complexity:** 5 (MEDIUM) — 6-10 files (+2), Rust and JS crossing (+1), compat risk on `res.json` (+1), one Cargo feature change (+1); risk override: none.
**Owner:** Agent
**Depends on:** PRD-RX-15, PRD-RX-23, PRD-RX-03.

## Context

Goals (`bench/workloads.sh`): json-post@1c >= 0.9x fulmine, json-post@4c >= 1.0x, api >= 1.5x. Baseline, official run `bench/results/20261211-015213-workloads-5106a48.json` (Ryzen 9 5900X, `oha -c 100 -z 10s -w`, median of 3): json-post@1c express-rs 19,815 req/s vs fulmine 58,005 (0.34x); json-post@4c 35,062 vs 55,914 (0.63x); api 25,889 vs 18,710 (1.38x).

The desktop is shared with every lane (load 40-85 during this work), so A/B ran on the quiet Debian laptop (i7-1360P, `bench/ab.sh`, snapshots, interleaved, same-host ratios). Profile (`node --cpu-prof`, json-post, libuv lane, 1 core, about 15.8 us per request after the first wins; fulmine about 8 us): napi crossings 23%, libuv/hyper 11%, `JSON.parse` 7%, `setHeader` and header validation 7%, ETag sha1 5%, `res.json`/`send` generic work about 20%, router and constructors 15%. On the api row the V8 thread is the limit (90% CPU, `JSON.stringify` of the 40-item payload is 36% of it) and gzip ran on `miniz_oxide`.

## Solution

1. `cors()` with a fixed origin replays the recorded simple-request headers: no `origin` header read, no closures (`lib/native.js`).
2. `Request.takeJson(limit)` (Rust): one crossing replaces `header('content-type')` + `takeBody()` + `toString()`; no allocation in the type check; `fastJson` falls back to the real body-parser for every other case.
3. `req.readable` reads `_consumed`: a consumed body builds no Readable state.
4. Lean `res.json()` (`lib/json.js`): for stock settings it sets Content-Type, Content-Length and ETag directly and ends the response; any other shape runs Express's own `json()`.
5. `req.fresh`: `Request.conditional` says whether `if-none-match` or `if-modified-since` exist; with neither (and `req.headers` untouched) nothing reads headers.
6. `flate2` uses the `zlib-rs` backend (already in `Cargo.lock`): 25 us instead of 143 us per 2.2 KB gzip, measured in a scratch crate. `miniz_oxide`, `adler2` and `crc32fast` leave the build.

## Non-Goals

- Router, request/response construction and napi call batching (beatfulmine, RX-25, RX-27).
- Moving the ETag hash into Rust: `res.getHeader('etag')` (morgan `:res[etag]`) would then read nothing in JS.
- Fewer-work shortcuts: every request still parses its body, serializes a fresh payload and hashes it (Rule 3).

## Acceptance Criteria

- [x] AC-1 [local]: Express 5 compat suite 1259/1261. proof: `node scripts/compat-report.mjs` — Evidence: see Decisions (final run).
- [x] AC-2 [local]: Lean `res.json()` answers as Express does: same status, header names and order (content-type, content-length, etag), ETag value, 304 on `If-None-Match`, HEAD, preset Content-Type/ETag, json spaces, strong/off/custom etag, patched `res.send`. proof: `node --test test/integration/json-reply.test.mjs` on `LANE=uv`, `LANE=tokio` and `TARGET=express` — Evidence: 4 tests pass on each express-rs lane, 3 pass and 1 skip (express-rs-only structure check) on real Express. A differential script (107 cases: 28 res.json shapes x settings, conditional, HEAD, POST) printed raw responses from real Express and express-rs: identical except two hyper-vs-Node header-order cases (205 content-length position, `Transfer-Encoding` vs `Connection` order) that the same script shows on the commit before this PRD.
- [x] AC-3 [local]: json-post improves >= 3% per kept lever. proof: `bench/ab.sh json-post` (laptop, libuv lane, 7 rounds x 4 s, `oha -c 100`, paired medians vs base `5829ba8`) — Evidence: cors replay 1.03-1.05x; + takeJson 1.16-1.18x vs base; + readable 1.01-1.04x more (pin 1.04x); + lean json + conditional + zlib-rs: 1.35x free (49,913 -> 67,320 req/s) and 1.385x pinned to 1 core (47,335 -> 66,406 req/s); p99 3.93 -> 2.82 ms pinned.
- [x] AC-4 [local]: json-post@1c >= 0.9x fulmine, json-post@4c >= 1.0x, api >= 1.5x. proof: `npm run bench -- json-post api` — Evidence: see 2026-12-11 final measurements below. Earlier result on the quiet laptop fell short (fulmine 127k at 1 core there; express-rs 54k before, 66k after = 0.52x). ⚠️ api: V8-thread bound; gzip no longer costs the pool 143 us per reply. The official sweep after this merge gives the desktop numbers. Ceiling recorded under Decisions.
- [x] AC-5 [local]: Rule 2 holds: a GET that carries no validator header reads no request header; json() reads no `content-type` header on a Rust-buffered body; a fixed-origin cors() reads no `origin`. proof: `node --test test/integration/lazy.test.mjs test/native/body.test.mjs test/native/cors-compression.test.mjs` — Evidence: red on the old code (headers read), green now, on both lanes.

## Execution Phases

#### Phase 1: profile and body/cors levers
**Status:** DONE 2026-12-10 — commit `adf36cd`.
**Files:** `lib/native.js`, `lib/request.js`, `src/request.rs`, `test/native/body.test.mjs`, `test/native/cors-compression.test.mjs`

#### Phase 2: response path and gzip
**Status:** DONE 2026-12-10 — commit `ebd988f`.
**Files:** `lib/json.js`, `lib/express.js`, `lib/response.js`, `Cargo.toml`, `Cargo.lock`, `src/request.rs`, `test/integration/json-reply.test.mjs`, `test/integration/lazy.test.mjs`

## Decisions

- 2026-12-10 (agent): **Measure on the laptop, not the shared desktop.** Desktop load was 40-85: CPU time per request varied 141-213 us for the same build. The laptop gave paired ratios with 1-3% spread. The pure-JS path was also timed in-process with a fake Rust handle (no sockets): lean `res.json` saves 2-3 us of about 10 us on json-post and about 7 us on api.
- 2026-12-10 (agent): **Discarded after measurement:** removing the panic-guard wrapper on napi calls (0.99x: the cost is the napi call, not the wrapper); skipping header validation (upper bound +1.5-3.7%); skipping the ETag hash (upper bound +4-5%, not allowed: Rule 3 and `getHeader('etag')`); inline gzip (RX-23).
- 2026-12-10 (agent): **`takeJson` also fixes a uv-lane bug:** the old `fastJson` ignored `Content-Encoding`, so a content-encoded body parsed as text on the libuv lane; Express answers 415 for an unknown encoding. Test: `json(): BOM, empty, charset, array and a bad body ...`.
- 2026-12-10 (agent): **`zlib-rs` backend** needs a PRD decision (Cargo pin rule): the crate was already pinned in `Cargo.lock`; the feature switch removes three crates and changes the gzip bytes (385 vs 394 bytes for the test payload); clients decode both.
- 2026-12-10 (agent, ceiling, consult of Gemini Neon High, `.afk/agy-jsonapi-help-1.txt`): json-post@1c cannot reach 0.9x inside this scope. Remaining per-request cost after this PRD (about 15.8 -> 12-13 us vs fulmine 7.9 us): napi crossings and `Request` objects (RX-27), router and `Reflect.construct` of req/res (beatfulmine, RX-25), hyper and libuv transport, irreducible `JSON.parse`/`stringify` about 1.6 us. Its ranked levers beyond what shipped: Rust-side ETag at reply (rejected: `getHeader('etag')`), batched replies on the Tokio lane (+10-15% at 4c, not built: invasive, overlaps RX-27/RX-28), skip the per-request `nextTick` and 4 `emit`s (+3-5%, not built: changes `writableFinished` timing), deferred static headers (+2-6%), packed method/url dispatch (RX-27).
- 2026-12-10 (agent): **Rows json-post@4c and api stay open:** the V8 thread limits both. RX-28 (workers) scales the V8 thread; the api payload `JSON.stringify` (about 8 us of 22 us) is the user's work and stays.
- 2026-12-10 (agent, review gate Opus 5.5 xhigh, `.afk/review-jsonapi.txt`): verdict FIX for one defect: `takeJson` checked only the wire headers, so a middleware that rewrote `req.headers['content-type']` or `['content-encoding']` still got a parsed body (Express and `main` give `undefined`). Fix: `fastJson` checks the JS-side headers when `req._headers` exists (`jsHeadersAreUtf8Json`); the bench path never builds them and keeps the 1-FFI path. Test: `json() honors a content-type or content-encoding that JS rewrote on req.headers` (red on the old code, green on both lanes and on real Express). Final gate: compat 1259/1261 from a plain path (`.claude` in the path makes `send` treat the tree as dotfiles: 800/808); `npm run check` green except one timing test in `shutdown.test.mjs` per run (a different one each run) at host load 100+; the file passes 3/3 on each lane alone.

### 2026-12-11 — one-core handoff

- The pinned row uses libuv with 100 connections. The Tokio park kept scheduling empty pulls and held the test processes open. Saved it in stash. The binary codec and constructor experiments failed paired A/B. See [the performance log](../../performance-log.md#2026-12-11--rx-32-follow-up-synchronous-json-dispatch) for the complete trial table, flags, host loads and rejected probes.
- Keep the original synchronous JS callback on the first literal body route after a stock JSON parser and optional wildcard CORS. OXC restricts request use to body reads and response use to terminal object JSON with an ordinary status. Closures still execute. On a handler throw the ordinary router receives the error and mutated body without a second handler call. Unknown syntax and mixed batches retain normal Express dispatch.
- Three paired trials on the i7-1360P with Node 24.22.1 and oha -c 100 gave 2.117× baseline for libuv callback return (-z 5s, load 1.63), 1.452× baseline for direct Tokio handlers (-z 4s, load 7.42), and another 1.158× for a single Tokio batch owner (-z 4s, load 6.77). The last step also gained 1.543× on the Ryzen 9 5900X pinned to CPUs 0–3 (-z 4s, load 18.63).
- Smoke only, i7-1360P, load 7.9, oha -c 100 -z 4s -w. The combined prototype reached 1.27× Fulmine and 1.77× Go at one core, 1.96× Fulmine and 0.98× Go at four cores. The owner target of 2× Fulmine remains open.
- Red-green checks covered the reply crossing, unsafe property updates and a late response override. Three JSON integration cases passed on Tokio, libuv and real Express. Compatibility passed 1261/1261. Formatting-only changes to README and one tracked bridge result unblock Biome. The gate uses a tracked-file copy to keep an unrelated untracked result intact.
- Gate before the implementation commit passed on the tracked tree (taskset -c 1-6 npm run check). Rust 46 passed. Node tests passed 424 with 10 skipped, uv 164 with 1 skipped, Express 266 with 164 skipped. The first unrestricted run stalled in accept-emfile under load. That test passed alone and on the six-CPU rerun.

### 2026-12-11 — bounded HTTP/1.1 path

- Decision. Pin httparse at =1.10.1, the same version already locked under hyper. The libuv lane can consume exactly one complete, small, length-delimited JSON request from an owned read. The first miss gives all input to hyper permanently. Every response serializes the handler result and computes its length, date and ETag.
- A raw TCP test caught a dropped reply when JS closed the listener inside the handler. The fix defers reentrant shutdown during dispatch. The five integration tests passed on libuv, Tokio and Express, including split bodies and pipelining. Rust also checks ambiguous and incomplete framing.
- The callback build reached 1.64× Fulmine at one core and 2.46× at four (Ryzen 9 5900X, load 36.2, oha -c 100 -z 8s -w, median of three). The guarded keep-alive change gained a further 1.423× paired on the desktop (load 25.87) and 1.262× on the i7-1360P (load 2.54), oha -c 100 -z 5s, three pairs. See [the measurement table](../../performance-log.md#2026-12-11--rx-32-keep-alive-follow-up) for trials, saturation and SLO results.

### 2026-12-11 — JSON dashboard and load gates

- [Recorded run](../../../bench/results/20261211-203408-workloads-eb48c14.json) at eb48c14. Ryzen 9 5900X, load 18.6, Node 24.22.1, three interleaved runs with oha -c 100 -z 8s -w. One core delivered 82,241 req/s, 1.78× Fulmine, 6.86× Express, 2.04× Go and 2.7 ms p99 vs 18.4 ms for Express. Four cores delivered 119,585 req/s, 2.33× Fulmine, 8.83× Express, 0.90× Go and 2.4 ms p99. Both dashboard checks passed. The 2× one-core stretch goal remains open.
- At 60% on the same desktop with -q 49344 added, p99 was 3.052 ms (median of three, load 14.3–16.94). All responses were 201 and there were no transport errors. [Cross-host results and paired regressions](../../performance-log.md#2026-12-11--rx-32-dashboard-verification) show how the ratios vary with hardware and load.
- The first pre-commit check missed the Brotli latency threshold (19.20 ms vs 8.62 ms idle). The complete tracked-tree check passed with taskset -c 1-4. Rust 47 passed, Node 426 passed with 10 skipped, uv 164 passed with 1 skipped, Express 268 passed with 164 skipped. The release uv fairness test recorded a 19 ms maximum gap.

- Decision. Skip the redundant JS scope on libuv only. On i7-1360P, oha -c 100 -z 5s, this won 1.044× over five pairs at load 5.29 and 1.042× over seven at 6.40. Keep the Tokio scope because removing it loses the listen store. Reject a date and header formatting experiment at 1.005× across five pairs at load 6.18.

### 2026-12-11 — RX-32 handoff verification

- [d5c500e](../../../bench/results/20261211-205026-workloads-d5c500e.json) on Ryzen 9 5900X, load 24.0, Node 24.22.1, oha -c 100 -z 8s -w, three interleaved runs. The desktop passed both JSON rows with zero errors. One core reached 1.87× Fulmine, 6.68× Express and 2.50× Go, p99 2.4 ms vs Express 13.2. Four cores reached 2.70× Fulmine, 9.51× Express and 0.90× Go. At 60% one-core load, adding -q 53627, median p99 was 2.987 ms (load 20.25–21).
- Keep the 2× one-core goal open. On the i7-1360P the paired one- and four-core ratios were 1.675× and 1.477× Fulmine, oha -c 100 -z 5s, five rotating rounds, loads 5.54 and 4.34. [Performance log](../../performance-log.md#2026-12-11--rx-32-final-json-measurements) includes this cross-check and the older floors missed on the loaded desktop. [RX-37](PRD-RX-37-equal-core-go-throughput.md) measures worker scaling separately.
- Pre-commit tracked snapshot, taskset -c 1-4 npm run check including npm test. Rust 47 passed, Node 427 passed with 10 skipped, uv 164 with 1 skipped, Express 269 with 164 skipped. Release checks passed on both lanes and real Express (six JSON cases each), standalone TARGET=express integration 202 passed with 93 skipped, LANE=uv npm run test:uv 164 passed with 1 skipped, compatibility 1261/1261, fairness maxGap 9 ms.

The bridge repeat passed AC-4/5/6. Ryzen 9 5900X, load 15.9, oha -c 500 -z 30s -w, three runs, 119,518 req/s, 6.26× Express, zero errors and -0.5% RSS drift. The prior run at load 17.0 missed AC-5 with a 13.7% drop.

### 2026-12-11 — Final handoff results

- [51a5b2d](../../../bench/results/20261211-212044-workloads-51a5b2d.json), Ryzen 9 5900X, load 23.3, oha -c 100 -z 8s -w, median of three. One core reached 2.24× Fulmine, 7.81× Express, 2.93× Go, p99 2.4 ms vs Express 13.1. Four cores reached 3.03× Fulmine and 1.10× Go. At -q 61705 (60% target), load 25.72–27.37, median 60,247 req/s and p99 4.547 ms with zero errors.
- API reached 2.16× Fulmine (Ryzen 9 5900X, load 30.84, oha -c 100 -z 4s, three rounds), clearing RX-32's 1.5× criterion. The higher handoff floors for API, routes-pure and both static rows remain unconfirmed. See [the cross-host regression table](../../performance-log.md#2026-12-11--rx-37-equal-core-results).
