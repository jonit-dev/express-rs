# PRD-RX-19 — Opt-In Native Middleware: Rate Limit, Response Cache, Multipart

**Status:** NOT STARTED
**Priority:** P3 — FR-3.4 and FR-4.4 ask for them, but `express-rate-limit`, proxies and `busboy`/`multer` (bounded after RX-08) already cover the needs. No user has asked yet (roadmap backlog).
**Complexity:** 5 (MEDIUM) — 1–5 files (+1), three new native modules judged as one new system (+2), shared limiter state across Tokio workers (+2); risk override: none.
**Owner:** Agent
**Depends on:** PRD-RX-08 (streamed request bodies for multipart), PRD-RX-15 (tiers), PRD-RX-23 (offload pool for multipart), PRD-RX-13 (benchmarks; these features stay out of every benchmark route).

## Context

Conflict C4 in the FR doc: the roadmap backlog held these three items until a demand signal. FR-3.4 and FR-4.4 now ask for them as opt-in features. All three are new APIs, not Express drop-in behavior. AGENTS.md rule 3 bans response caches in benchmark routes, so none of these may raise a published number.

## Solution

Each feature is a factory on the `express-rs` export, registered with `app.use()` like any middleware. The Rust layer acts when the factory marks the route. Each is off unless the app calls it.

- `express.rateLimit({ windowMs, limit, key: 'ip' | (req) => string })`: sliding window per key in Rust. A `key` function forces a JS hop, so only `'ip'` is zero-JS. Responses and headers match `express-rate-limit` (`RateLimit-*`, 429).
- `express.cache({ ttlMs, vary })`: caches `GET` 200 responses per path and `vary` headers. Honors `Cache-Control: no-store` and `private` from the handler.
- `express.multipart({ dest | onFile })`: streams parts to disk in Rust. `req.files` and `req.body` match `multer`'s shape. S3 is a user `onFile` stream, not a built-in.

Per-process state only. In a cluster, each process limits on its own, like the default `express-rate-limit` memory store. The README states that.

## Non-Goals

- A distributed (Redis) rate-limit store.
- Built-in S3 upload.

## Acceptance Criteria

- [ ] AC-1 [local]: `express.rateLimit({ windowMs: 1000, limit: 5 })` returns 429 on the 6th request in a window with `express-rate-limit`'s headers, and 0 JS calls for the rejected request. proof: `node --test test/native/rate-limit.test.mjs` — Evidence: pending.
- [ ] AC-2 [local]: `express.cache({ ttlMs })` serves a second `GET` without a JS call, skips `no-store` and `private` responses, and expires after the TTL. proof: `node --test test/native/cache.test.mjs` — Evidence: pending.
- [ ] AC-3 [local]: `express.multipart({ dest })` stores a 256 MiB upload with RSS growth under 64 MiB, and `req.files` matches `multer`'s fields for the same request. proof: `node --test test/native/multipart.test.mjs` — Evidence: pending.
- [ ] AC-4 [local]: No benchmark route in `bench/` uses these factories. proof: `! grep -rn 'rateLimit\|express.cache\|multipart' bench/` — Evidence: pending.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Native rate limit | `app.use(express.rateLimit(...))` → `lib/native.js` marker → Rust limiter | New, opt-in | AC-1 |
| Native cache | `app.get(path, express.cache(...), handler)` → Rust cache | New, opt-in | AC-2 |
| Native multipart | `app.post(path, express.multipart(...), handler)` → Rust parser | New, opt-in | AC-3 |

## Decisions

- 2026-12-09 (João, architecture adopted): [dual-lane hybrid](../architecture.md). Rate limit and cache are Tier 0 routes (no JS) on both lanes. Multipart is Tier 2 and runs on the PRD-RX-23 offload pool.

## Execution Phases

#### Phase 1: Rate limit
**Status:** NOT STARTED
**Files:** `lib/native.js`, `src/native/rate_limit.rs`, `src/native/mod.rs`, `test/native/rate-limit.test.mjs`
- [ ] Limiter matches `express-rate-limit` responses. proof: `node --test test/native/rate-limit.test.mjs` — covers AC-1.

#### Phase 2: Response cache
**Status:** NOT STARTED
**Files:** `lib/native.js`, `src/native/cache.rs`, `test/native/cache.test.mjs`
- [ ] Cache hits skip JS and respect `no-store`. proof: `node --test test/native/cache.test.mjs` — covers AC-2, AC-4.

#### Phase 3: Multipart
**Status:** NOT STARTED
**Files:** `lib/native.js`, `src/native/multipart.rs`, `Cargo.toml` (pinned `multer` crate), `test/native/multipart.test.mjs`
- [ ] Streams to disk with bounded memory and `multer`-shaped fields. proof: `node --test test/native/multipart.test.mjs` — covers AC-3.
