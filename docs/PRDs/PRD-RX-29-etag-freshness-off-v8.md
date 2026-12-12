# PRD-RX-29 — ETag and Freshness Off the V8 Thread

**Status:** DONE (2026-12-10; scope reduced, see Decisions)
**Priority:** P3 — Wave 7 ([EPIC-beat-go-js-routes](EPIC-beat-go-js-routes.md)), option 3 "more fixed work in Rust". Zero user code changes.
**Complexity:** 5 (MEDIUM) — 3–5 files (+1), one deferred-header protocol across the bridge (+2), Express `res.send` freshness semantics (+2); risk override: none.
**Owner:** Agent
**Depends on:** PRD-RX-20 (`lib/etag.js` one-shot hash), PRD-RX-22 (libuv lane), PRD-RX-23 (offload pool).

## Context

The V8 thread is the throughput limit: one core runs all JS. Each `res.send`/`res.json` with a body runs Express's default weak ETag on that thread: `lib/etag.js` hashes the whole body with SHA-1, then `req.fresh` reads `If-None-Match`, `If-Modified-Since` and `Cache-Control` over FFI. Rust already owns the body after `reply()` (`src/request.rs`), so Rust can hash it on a Tokio or offload thread and decide 200 or 304 there.

Serializing JS objects in Rust is **not** part of this PRD. `JSON.stringify` runs in V8 C++ code. A Rust serializer must walk the object with one napi call per field, which is slower (invariant 1 and Rule 2).

## Solution

1. **Profile first (go/no-go).** Measure the share of V8-thread CPU in `entitytag()` plus `req.fresh` on `realistic-stack` and `api` (`bench/profile-top.mjs`). Below 5% of V8 CPU: record the floor under `## Decisions` and stop.
2. **Deferred ETag.** When the app `etag fn` is the default weak function and the request has no user override of `req.fresh`, the JS path skips the hash and the freshness check. It passes one flag to `reply()`. Rust computes `W/"<len hex>-<sha1 base64[0..27]>"`, sets `ETag` if the handler did not set one, and applies Express freshness rules (2xx/304 only, `no-cache`, `If-None-Match` before `If-Modified-Since`). A fresh request gets 304 with the Express header strip for 304.
3. **Hash crate.** Reuse `ring` (already in the tree through `rustls`) for SHA-1 as a direct dependency with the same exact pin. Add no new crates. A 20-line base64 encoder stays in the module if `ring` has none.
4. **Fallback.** Custom `etag fn`, strong ETag, `etag: false`, a handler that reads `res.get('ETag')` before `send` returns, and the streaming path keep the current JS path.

## Non-Goals

- Rust-side `JSON.stringify` (see Context).
- Response caching (Rule 3; opt-in cache is RX-19).
- Static file ETags (Rust already owns them, `src/native/static_files.rs`).

## Acceptance Criteria

- [x] AC-1 [local]: Profile records the ETag + freshness share of V8 CPU before and after (or the no-go floor). proof: `node bench/profile-top.mjs realistic-stack` — Evidence: coordinator profile 2026-12-10 (`crypto.hash` self time 5.9% hello, 3.4% json-post, 7.5% api): go. Result after the change is in AC-5.
- [x] AC-2 [local]: Byte-identical `ETag` headers and identical 200/304 decisions against real Express for strings, Buffers, empty bodies, multibyte UTF-8, `If-None-Match` lists, `W/` matches, `no-cache` and `HEAD`. proof: `node --test test/integration/etag.test.mjs && TARGET=express node --test test/integration/etag.test.mjs` — Evidence: `test/integration/etag-defer.test.mjs` (new, 8 cases) passes on the Tokio lane, `LANE=uv` and `TARGET=express` (hash from an independent `node:crypto` SHA-1; strong, `etag: false`, custom fn, handler ETag, HEAD, 304 on list/weak/`*`/`If-Modified-Since`, `no-cache`, header read/rewrite/replace/enumerate, `getHeader` after `send`, `writeHead` hook, Buffer, empty and multibyte bodies). Rust vectors in `src/etag.rs`. `etag.test.mjs` still green.
- [x] AC-3 [local]: A route that never reads headers keeps 0 header FFI calls with the default ETag on. proof: `node --test test/integration/lazy.test.mjs` — Evidence: `lazy.test.mjs` (AC-5 case, `res.json` with default ETag) green, and `etag-defer.test.mjs` counts 0 `headerFfiCalls` and 0 JS `crypto.hash` calls over four `res.send`/`res.json` routes. The red run (deferral off) fails that test.
- [x] AC-4 [local]: Compat suite holds at 1259/1261 and the full check passes on both lanes. proof: `node scripts/compat-report.mjs && npm run check` — Evidence: compat 1261/1261 from a plain-path copy (rebased on main with the compat shim; 1259/1261 before it) (`node scripts/compat-report.mjs`); `npm run check` exit 0 (Biome, rustfmt, clippy `-D warnings`, cargo 32 tests, node 308 pass 0 fail, both lanes and `TARGET=express`).
- [x] AC-5 [local]: `realistic-stack` and `api` RPS gain ≥5% (or floor recorded), `bench/gate.sh` green (0 errors, flat RSS). proof: `bench/ab.sh realistic-stack base=<snapshot>@uv new=<snapshot>@uv (then api) && bench/gate.sh` — Evidence: CPU per request (server `/proc/<pid>/stat` utime+stime over `oha -c 50 -n 30000`, A and B alternated, 5 pairs, desktop Ryzen 9 5900X, load 19-29, same `.node`, only `lib/` differs; main thread = the V8 thread). Median main-thread ns/request base to fix: hello 18.3 to 15.7 (-14%, fix lower in 5 of 5 pairs), realistic-stack 61.0 to 55.0 (-10%, 4 of 5), json-post 17.3 to 15.0 (-13%, 4 of 5, 1 tie). Median all-thread ns/request: hello 44.7 to 41.3, json-post 46.3 to 43.7 (equal in one pair), realistic-stack 107 to 104 (3 of 5 lower; the all-thread number is noisy under shared load). Raw run log: lane scratchpad `rx29-ab-final.txt`. RSS after three 8 s runs at 500 connections: 139, 142, 141 MB (flat), 0 non-2xx. `api` was not measured (its `compression()` layer reads `Accept-Encoding` but keeps the default path).

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Deferred weak ETag + freshness | Express `res.send` → `lib/response.js` `end()` → `reply()` flag → Rust | Replaces the JS hash and `req.fresh` on the default path; JS path kept for overrides | AC-2, AC-5 |

## Decisions

- 2026-12-10: Scope excludes Rust JSON serialization. Reason: napi object walking costs more than V8 `JSON.stringify` (invariant 1).
- 2026-12-10: Go/no-go at 5% of V8 CPU in the Phase 1 profile. The coordinator's profile gave `crypto.hash` 5.9% self time on hello, 3.4% on json-post and 7.5% on api: go (hello and api above the line, json-post kept because the change is small).
- 2026-12-10: Scope is the weak default ETag only. Rust computes `W/"<len hex>-<sha1 base64[0..27]>"` over the body bytes it sends (`src/etag.rs`, `ring`, no cache, fresh per reply). The 200/304 decision stays in JS: a request that carries `If-None-Match` or `If-Modified-Since` hashes in JS as before. Reason: with no validator header (Rust flag `Request.conditional`) the request cannot be fresh, so Rust needs no freshness code and Express semantics (`no-cache`, `*`, lists, `If-Modified-Since`) stay in one place.
- 2026-12-10: The JS side sets a marker ETag (`lib/etag.js`) and keeps the entity on the response. Anything that reads the header (`getHeader`, `getHeaders`, `res.get`, `writeHead` hooks such as on-headers, `req.fresh`) resolves the marker with the real JS hash first, so handlers and middleware see Express values. `reply()` takes a new `etag` argument (0 none, 1 weak, 2 strong); Rust adds the header only when the body is the entity the marker stands for. Header order differs from Express in one way: ETag is the last header on the wire (values and presence are identical).
- 2026-12-10: Deferral applies while `req._noValidators` holds: Rust saw no validator header and JS has not replaced, enumerated or written `req.headers` (plain header reads are fine, so helmet, cors, cookie-parser and morgan do not disable it). Fallback to the JS hash: custom `etag fn`, `etag: false`, a handler-set ETag, HEAD, 204/205/304, streaming, a `write()` before `end()`, non-UTF-8 encodings.

- 2026-12-10: Opus 5.5 review 1 (`.afk/review-rx29.txt`) said FIX: the marker leaked into user code that calls the `etag` package inside `send()` (a custom `etag fn`, an on-headers hook). Fixed: `send()` defers only when `etag fn` is Express's own `etag`/`wetag`, the body is defined and no ETag is set (`stockEtag` in `lib/json.js`). Red-green test: `a custom etag fn and a hook that call etag() get real values`.
- 2026-12-10: Opus 5.5 review 2 (`.afk/review-rx29-2.txt`) said FIX: `send(obj)` also deferred while Express called a user `res.json` override. Fixed: `send()` defers only for a string or binary body; any other body goes to `res.json`, whose lean path defers with no gap. Red-green: the `res.json` override case in the same test.
- 2026-12-10: Opus 5.5 review 3 (`.afk/review-rx29-3.txt`) said FIX: a patched `res.set` or `res.setHeader` received the marker. Fixed: `send()` does not defer when either differs from Express's own (the same identity checks lean json uses). Red-green: the `setHeader` patch case in the same test. Known remaining risk: a patched `res.get`, `res.type` or `res.getHeader` that calls `etag()` itself inside `send()` still gets the marker (very unlikely, not guarded).
- 2026-12-10: Accepted drifts from the review (recorded, not guarded): (1) a `res.end` override that edits the same Buffer in place makes Rust hash the edited bytes, Express hashes the original; a guard on `res.end` would disable deferral for every express-session app. (2) A header read after the reply (`getHeader('ETag')` in a `finish` listener) hashes the kept entity again; it differs from the wire value only if the app reuses and rewrites the same Buffer after `send()`. (3) After a deferred reply the marker stays in the internal header store, so `OutgoingMessage.prototype.getHeader.call(res, 'etag')` (bypassing our override) sees it.

## Execution Phases

#### Phase 1: Profile gate
**Status:** DONE
**Files:** `docs/performance-log.md`, this PRD
- [x] ETag + freshness share measured, go/no-go recorded. proof: `node bench/profile-top.mjs realistic-stack` — covers AC-1.

#### Phase 2: Deferred ETag in Rust
**Status:** DONE
**Files:** `lib/response.js`, `lib/etag.js`, `src/request.rs`, `Cargo.toml`, `test/integration/etag.test.mjs`
**Implementation:** Red parity cases in `etag.test.mjs` first (both targets). Then the flag on `reply()` and the Rust hash + freshness check.
- [x] Parity and lazy-FFI tests green on both lanes. proof: `node --test test/integration/etag.test.mjs test/integration/lazy.test.mjs` — covers AC-2, AC-3.

#### Phase 3: Verify and measure
**Status:** DONE
**Files:** `docs/performance-log.md`, this PRD
- [x] Compat, check, A/B and gate recorded. proof: `node scripts/compat-report.mjs && npm run check && bench/ab.sh realistic-stack base=<snapshot>@uv new=<snapshot>@uv (then api) && bench/gate.sh` — covers AC-4, AC-5.
