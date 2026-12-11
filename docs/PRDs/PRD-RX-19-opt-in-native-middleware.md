# PRD-RX-19 — Opt-In Native Middleware: Rate Limit, Response Cache, Multipart

**Status:** DONE 2026-12-10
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

- [ ] AC-1 [local]: `express.rateLimit({ windowMs: 1000, limit: 5 })` returns 429 on the 6th request in a window with `express-rate-limit`'s headers, and 0 JS calls for the rejected request. proof: `node --test test/native/rate-limit.test.mjs` — Evidence: ✅ 2026-12-10, 6/6 pass on the Tokio lane and on `LANE=uv`, skipped on `TARGET=express`. The 6th request gets 429 with `jsDispatchCount` delta 0. A scratch run of the same three requests against `express-rate-limit@8.7.6` (`standardHeaders: 'draft-6'`, `legacyHeaders: false`) and `express.rateLimit` gave identical status, headers and body.
- [ ] AC-2 [local]: `express.cache({ ttlMs })` serves a second `GET` without a JS call, skips `no-store` and `private` responses, and expires after the TTL. proof: `node --test test/native/cache.test.mjs` — Evidence: ✅ 2026-12-10, 8/8 pass on the Tokio lane and on `LANE=uv`, skipped on `TARGET=express`. The second `GET` has `jsDispatchCount` delta 0. `no-store`, `private`, `Set-Cookie`, 404 and POST replies reach the handler on every request. An entry expires after `ttlMs` (200 ms, checked after 300 ms).
- [ ] AC-3 [local]: `express.multipart({ dest })` stores a 256 MiB upload with RSS growth under 64 MiB, and `req.files` matches `multer`'s fields for the same request. proof: `node --test test/native/multipart.test.mjs` — Evidence: ✅ 2026-12-10, 8/8 pass on the Tokio lane and on `LANE=uv` (debug build), skipped on `TARGET=express`. The server runs in its own process: RSS grew by 1.9 MiB (Tokio) and 2.1 MiB (uv) during a 256 MiB upload, against the 64 MiB limit, and the stored file has the sent SHA-256. A scratch run of one request against `multer@2` (`any()`, disk storage) and `express.multipart({ dest })` gave the same `req.body` and `req.files` apart from the random file names (an empty file input is skipped by both).
- [ ] AC-4 [local]: No benchmark route in `bench/` uses these factories. proof: `! grep -rn 'rateLimit\|express.cache\|multipart' bench/` — Evidence: ✅ 2026-12-10, no match (exit 0 on the negated command).

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Native rate limit | `app.use(express.rateLimit(...))` → `lib/native.js` marker → Rust limiter | New, opt-in | AC-1 |
| Native cache | `app.get(path, express.cache(...), handler)` → Rust cache | New, opt-in | AC-2 |
| Native multipart | `app.post(path, express.multipart(...), handler)` → Rust parser | New, opt-in | AC-3 |

## Decisions

- 2026-12-10 (agent): the rate limit uses a fixed window per key, not a sliding window. `express-rate-limit`'s memory store does the same, and a fixed window gives the exact `RateLimit-Reset` and `Retry-After` values it sends.
- 2026-12-10 (agent): the headers are `express-rate-limit`'s `standardHeaders: 'draft-6'` set (`RateLimit-Policy`, `-Limit`, `-Remaining`, `-Reset`, plus `Retry-After` on 429), without the legacy `X-RateLimit-*` set. The 429 body is its default message, sent as `res.send` does (HTML content type, weak ETag).
- 2026-12-10 (agent): the Rust stage only rejects a key that is already over its limit. The JS layer counts every request that reaches it, sets the headers and answers a 429 for a race. Both read one Rust counter (`RateLimiter` napi class). This keeps one counting path and no extra FFI channel for the headers of allowed requests.
- 2026-12-10 (agent): a Rust stage for `rateLimit` or `cache` is registered only when the layer is mounted at `/`, comes before every static, cors and compression stage, and (rate limit) the app has no `trust proxy`. Rust keys the limiter on the socket address, and `req.ip` differs behind a proxy. In every other case the JS layer alone does the work. On both lanes these stages answer before the other native stages (`Native::answer_inline`); on the libuv lane they run on the V8 thread.
- 2026-12-10 (agent, agy gate round 1): once a native rate limit is registered, a later static, cors, cache or second rate limit layer stays in JS. A native stage that answers without JS would skip the limiter and its count. A cache before the limiter is native: its hits skip the limiter, as in Express order.
- 2026-12-10 (agent): the cache is keyed by `req.originalUrl` plus the values of the `vary` request headers. The JS layer skips a reply that sets `Set-Cookie`, says `no-store`, `no-cache` or `private`, or varies on a header not in `vary`. A request with `Authorization`, with `Cookie` (unless `vary` lists `cookie`), or with a range or precondition header is never answered from the cache by Rust or JS; a plain `If-None-Match` or `If-Modified-Since` request is answered by JS from the stored reply (304). The JS layer decides what to store after `res.end` has run and only when `res.headersSent` is true, so `writeHead` hooks (on-headers, cookie-session) have already set their headers and a reply built for a client that left is not stored. The headers of the rate limiter (`ratelimit-*`) are not stored. A hit is not compressed. Limits: 1024 entries and 1 MiB per body (fixed constants, no LRU).
- 2026-12-10 (agent): the rate limit and cache tests compare with hard-coded `express-rate-limit` values. The package is not a dependency of this repo, so the identical-output check ran once in a scratch directory (see AC-1).
- 2026-12-10 (agent): the `multer` crate is added as `=3.1.0` with default features off (this PRD names it in Phase 3). It pulls `encoding_rs`, `mime`, `spin`, `simdutf8` and a few small crates. The `tokio` `io-util` feature is on now (it was already on through other crates; the pin is the same).
- 2026-12-10 (agent): multipart is a plain JS middleware that calls `req._handle.parseMultipart`. Rust takes the body stream (`Upload::start_native`), reads one frame at a time and writes file parts through a 256 KiB `BufWriter`. File names are 24 random hex characters from JS plus an 8 digit counter (32 characters, like multer). A malformed body answers 400 and the files already written are removed; an I/O error answers 500. A text field over 1 MiB fails the request (busboy's default `fieldSize`).
- 2026-12-10 (agent): `onFile(file, stream)` sends each file part to JS as start, data and end events. Rust waits for the promise of each event, so the stream applies backpressure. The result of `onFile` is merged into the `req.files` entry. When parsing fails after a file part has started, JS destroys the stream `onFile` is reading with the error. Not built: field names such as `a[b]` are not expanded. (The "no `limits` options" call of this entry is replaced by the 2026-12-10 audit entry below.)
- 2026-12-10 (agent): AC-3 compares with multer's documented file fields in the test and with the real `multer@2` once in a scratch directory, because multer is not a dependency of this repo. `lib/panic.js` lists the two new napi classes (`RateLimiter`, `ResponseCache`) so its guard wraps their methods and does not turn the classes into plain functions.
- 2026-12-10 (agent, audit fix native-mw-1 + napi-unsafe-4): `express.multipart` has limits now, because a body with no closing boundary, an endless part, or thousands of parts grew memory or disk until `requestTimeout`. Option `limits` takes busboy's names `fieldNameSize` (100 B), `fieldSize` (1 MiB), `fields` (1000), `fileSize` (1 GiB), `files` (100), `parts` (default `fields + files`), plus three new names: `fieldsSize` (8 MiB for all text fields together: 1000 fields of 1 MiB would otherwise be 1 GiB of heap and V8 strings), `headerSize` (80 KiB: the bytes that may arrive while multer looks for the end of the part headers or for the first boundary) and `bodySize` (2 GiB, the whole body). `Infinity` turns a limit off. The defaults are above busboy's own (all unlimited, except fieldNameSize and fieldSize) on purpose, so that AC-3 (a 256 MiB file) still passes with no options. `headerPairs` is not offered: the pinned `multer` 3.1.0 fixes 32 header lines per part (more is a 400); `limits.headerPairs` throws a TypeError, as does any unknown name. A limit hit stops the read, removes the files already written and calls `next(err)` with a multer-shaped error: `name` `MulterError`, `code` (`LIMIT_FILE_SIZE`, `LIMIT_FIELD_VALUE`, `LIMIT_FIELD_KEY`, `LIMIT_FIELD_COUNT`, `LIMIT_FILE_COUNT`, `LIMIT_PART_COUNT`, plus `LIMIT_FIELDS_SIZE`, `LIMIT_HEADER_SIZE` and `LIMIT_BODY_SIZE`), multer's `message` and `field`, and `status` 413 (multer sets no status, so Express would answer 500). The body stream feeds multer one frame per poll; a frame is refused when `headerSize` bytes already arrived since the last part body ended, so a header block of `headerSize` bytes always fits and a large part that follows it never counts. hyper closes the connection after the 413 reply, so the client stops sending. Decisions: (1) the file name sent by the client never reaches the path (the name is the random prefix plus a counter, and `originalname` keeps the part after the last slash); a test sends `../../x`, `..\\..\\x`, `/etc/passwd`, `.` and `..`. (2) Files of an upload that parsed fine are not removed when a later handler fails: multer does the same, and the app may already have moved them. (2b) `fieldNameSize` counts bytes and also applies to file parts (multer checks text fields only); a part with `filename=""` counts against `files` and `fileSize`. (3) A client that leaves mid-upload and every malformed body (no boundary, empty boundary, bare LF, 40 header lines, bad header names, truncated data and more) give a 400 and no file; no input panicked or hung. Evidence: `node --test test/native/multipart-limits.test.mjs` is red on the old binary (7 tests fail or hang: file size, no boundary with 192 MiB sent, 1 MiB header block, 10,000 fields, count limits, file name) and 15 of 15 on the Tokio lane and on `LANE=uv`; skipped on `TARGET=express` like the rest of this feature. The 256 MiB AC-3 test still passes (RSS growth 1.7 MiB). A scratch run against `multer@2` (`any()`, one request per limit) gave the same `code`, `message` and `field` for the six busboy limits, with status 500. Review: Opus 5.5 xhigh, round 1 FIX (`.afk/review-auditfix-multipart-r1.txt`), round 2 PROCEED (`.afk/review-auditfix-multipart.txt`). Gates: `npm run check` green; vendored Express compat suite 1261/1261 from a plain-path copy.
- 2026-12-09 (João, architecture adopted): [dual-lane hybrid](../architecture.md). Rate limit and cache are Tier 0 routes (no JS) on both lanes. Multipart is Tier 2 and runs on the PRD-RX-23 offload pool.
- 2026-12-10, audit native-mw-4 (lane `auditfix-js`): with the JS `compression()` before `express.cache()`, the cache stored `Content-Encoding: gzip` with the plain chunk it saw (compression encodes inside `res.end`, after cache() read the chunk), so the next client got an undecodable reply (`incorrect header check`). Reproduced on `b855f19`. Decision: `storable()` in `lib/native.js` refuses any reply whose final head carries a `Content-Encoding` other than `identity`. The same rule covers cache() before compression() (the outer wrapper hands cache() the encoded chunk). We do not store plain bodies with the header removed: that would only work for one stack order. Cost: a JS `compression()` around `cache()` stores nothing (always correct, never fast; use the native `express.compression()`). The other safety rules were re-checked and need no change: Set-Cookie replies (`hasHeader`), `Authorization` and `Cookie` requests (`SKIPPED`), `Cache-Control` `no-store`/`no-cache`/`private` (case-insensitive, also with `=`), and a `Vary` header outside the `vary` option (including `*`). Proof: `test/native/cache.test.mjs` (`cache() next to the JS compression()...`, both orders, plus a Set-Cookie reply), red then green on the default lane and `LANE=uv`; `TARGET=express` skips the whole file (Express has no `cache()`).

## Execution Phases

#### Phase 1: Rate limit
**Status:** DONE 2026-12-10
**Files:** `lib/native.js`, `src/native/rate_limit.rs`, `src/native/mod.rs`, `test/native/rate-limit.test.mjs`
- [x] Limiter matches `express-rate-limit` responses. proof: `node --test test/native/rate-limit.test.mjs` — covers AC-1.

#### Phase 2: Response cache
**Status:** DONE 2026-12-10
**Files:** `lib/native.js`, `src/native/cache.rs`, `test/native/cache.test.mjs`
- [x] Cache hits skip JS and respect `no-store`. proof: `node --test test/native/cache.test.mjs` — covers AC-2, AC-4.

#### Phase 3: Multipart
**Status:** DONE 2026-12-10
**Files:** `lib/multipart.js`, `lib/native.js`, `src/native/multipart.rs`, `src/upload.rs`, `Cargo.toml` (pinned `multer` crate), `test/native/multipart.test.mjs`
- [x] Streams to disk with bounded memory and `multer`-shaped fields. proof: `node --test test/native/multipart.test.mjs` — covers AC-3.
