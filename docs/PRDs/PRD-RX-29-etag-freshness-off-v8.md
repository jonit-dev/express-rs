# PRD-RX-29 — ETag and Freshness Off the V8 Thread

**Status:** NOT STARTED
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

- [ ] AC-1 [local]: Profile records the ETag + freshness share of V8 CPU before and after (or the no-go floor). proof: `node bench/profile-top.mjs realistic-stack` — Evidence: pending.
- [ ] AC-2 [local]: Byte-identical `ETag` headers and identical 200/304 decisions against real Express for strings, Buffers, empty bodies, multibyte UTF-8, `If-None-Match` lists, `W/` matches, `no-cache` and `HEAD`. proof: `node --test test/integration/etag.test.mjs && TARGET=express node --test test/integration/etag.test.mjs` — Evidence: pending.
- [ ] AC-3 [local]: A route that never reads headers keeps 0 header FFI calls with the default ETag on. proof: `node --test test/integration/lazy.test.mjs` — Evidence: pending.
- [ ] AC-4 [local]: Compat suite holds at 1259/1261 and the full check passes on both lanes. proof: `node scripts/compat-report.mjs && npm run check` — Evidence: pending.
- [ ] AC-5 [local]: `realistic-stack` and `api` RPS gain ≥5% (or floor recorded), `bench/gate.sh` green (0 errors, flat RSS). proof: `bench/ab.sh realistic-stack base=<snapshot>@uv new=<snapshot>@uv (then api) && bench/gate.sh` — Evidence: pending.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Deferred weak ETag + freshness | Express `res.send` → `lib/response.js` `end()` → `reply()` flag → Rust | Replaces the JS hash and `req.fresh` on the default path; JS path kept for overrides | AC-2, AC-5 |

## Decisions

- 2026-12-10: Scope excludes Rust JSON serialization. Reason: napi object walking costs more than V8 `JSON.stringify` (invariant 1).
- 2026-12-10: Go/no-go at 5% of V8 CPU in the Phase 1 profile.

## Execution Phases

#### Phase 1: Profile gate
**Status:** NOT STARTED
**Files:** `docs/performance-log.md`, this PRD
- [ ] ETag + freshness share measured, go/no-go recorded. proof: `node bench/profile-top.mjs realistic-stack` — covers AC-1.

#### Phase 2: Deferred ETag in Rust
**Status:** NOT STARTED
**Files:** `lib/response.js`, `lib/etag.js`, `src/request.rs`, `Cargo.toml`, `test/integration/etag.test.mjs`
**Implementation:** Red parity cases in `etag.test.mjs` first (both targets). Then the flag on `reply()` and the Rust hash + freshness check.
- [ ] Parity and lazy-FFI tests green on both lanes. proof: `node --test test/integration/etag.test.mjs test/integration/lazy.test.mjs` — covers AC-2, AC-3.

#### Phase 3: Verify and measure
**Status:** NOT STARTED
**Files:** `docs/performance-log.md`, this PRD
- [ ] Compat, check, A/B and gate recorded. proof: `node scripts/compat-report.mjs && npm run check && bench/ab.sh realistic-stack base=<snapshot>@uv new=<snapshot>@uv (then api) && bench/gate.sh` — covers AC-4, AC-5.
