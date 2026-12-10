# PRD-RX-03 — Rust-Native Hot-Path Middleware

**Status:** DONE (2026-12-09; agy Neon High gate PROCEED after the STEER fixes)
**Priority:** P2 — the speed headline depends on AC-1..AC-6; the drop-in product works without it.
**Complexity:** 5 (MEDIUM) — 6–10 files (+2), new module (+2), complex state in the hyper service layer (+1 judged partial); risk override: none.
**Owner:** Agent
**Depends on:** PRD-RX-02

## Context

After RX-02, every request enters JS. The common Express middleware (`express.static`, `express.json`, `express.urlencoded`, `cors`, `compression`) does work that Rust can do before V8 wakes up, or instead of V8. This is where the large wins come from.

## Solution

- **Detection:** `express.static()`, `express.json()`, `express.urlencoded()`, and the package's own `cors()` and `compression()` exports return marked middleware functions. `app.use()` sees the marker and registers a native stage in Rust instead of a JS layer. Unmarked third-party middleware stays in JS.
- **Order rule:** a native stage runs in Rust only while every layer before it is also native. If a JS layer comes first, the native stage runs at its place in the JS chain through an FFI call. This keeps Express ordering correct.
- **`express.static(dir)`:** `tokio::fs`, MIME from the extension, weak `ETag`, `Last-Modified`, `304` on `If-None-Match`, path-traversal guard (reject `..` after decode), `index.html` for directories. A hit never enters JS. A miss falls through to the next layer.
- **`express.json()` / `urlencoded()`:** buffer and parse in Rust with `limit` (default `100kb`), `413` over the limit, `400` on bad JSON. JS reads `req.body` lazily.
- **`cors()`:** preflight `OPTIONS` answered in Rust. Headers added on normal responses.
- **`compression()`:** gzip and brotli on the response stream by `Accept-Encoding`, with a size threshold.

## Non-Goals

- The third-party `cors` and `compression` npm packages are not intercepted. Users switch to this package's exports to get the native path.
- Range requests and `dotfiles` options for static, unless RX-04 tests require them.

## Acceptance Criteria

- [x] AC-1 [local]: A static file hit returns correct bytes, `Content-Type` and `ETag`, and a repeat with `If-None-Match` returns `304`, with 0 JS calls. proof: `node --test test/native/static.test.mjs` — Evidence: 2026-12-09 `node --test test/native/static.test.mjs` (both targets): bytes, `text/plain; charset=utf-8`, `W/"d-…"` ETag, Last-Modified, Cache-Control, 304 on If-None-Match (raw socket: fetch adds `Cache-Control: no-cache`); `jsDispatchCount()` delta 0 for every native hit.
- [x] AC-2 [local]: `GET /..%2f..%2fetc/passwd` and similar traversal paths return 403 or 404 and never read outside `dir`. proof: `node --test test/native/static.test.mjs` — Evidence: 2026-12-09 same file: 9 traversal forms (`../`, `%2e%2e`, `%2f`, `%5c`, `%00`, mounted) → 403/404, never `OUTSIDE-ROOT`; Rust unit test `rejects_traversal_and_odd_paths`.
- [x] AC-3 [local]: A JSON body over `limit` returns 413, malformed JSON returns 400, and valid JSON reaches `req.body`. proof: `node --test test/native/body.test.mjs` — Evidence: 2026-12-09 `node --test test/native/body.test.mjs` (both targets): JSON and urlencoded reach `req.body` with `bodyStreamCount()` delta 0 (Rust-buffered); 2 KiB over a `1kb` limit → 413 `entity.too.large`; `{"a":` → 400 `entity.parse.failed`; chunked body still parses.
- [x] AC-4 [local]: A CORS preflight is answered with 0 JS calls. A gzip or br response decodes to the original body. proof: `node --test test/native/cors-compression.test.mjs` — Evidence: 2026-12-09 `node --test test/native/cors-compression.test.mjs` (both targets): preflight 204 with the exact `cors` headers and `jsDispatchCount()` delta 0; gzip and br bodies decode to the original JSON; identity, below-threshold and HEAD stay plain with `Vary: Accept-Encoding`; fixed origin + credentials. `cargo test --lib`: 11 Accept-Encoding vectors, each checked against negotiator 0.6.5 in Node.
- [x] AC-5 [local]: A JS middleware registered before `express.static` still runs first. proof: `node --test test/native/order.test.mjs` — Evidence: 2026-12-09 `node --test test/native/order.test.mjs` (both targets): a JS layer before static runs first; a JS answer wins.
- [x] AC-6 [local]: `oha` results for three workloads (static asset, JSON POST echo, CORS + gzip + JSON + route) vs `express@5.3.0` with the npm `cors` and `compression` packages, recorded in a table in this PRD. proof: `bench/workloads.sh` — Evidence: 2026-12-09 `RUNS=3 DUR=10 bench/workloads.sh`, interleaved rounds, table under Phase 3. Every workload beats express (gate: none under 1.0x).
- [x] AC-7 [local]: Native `urlencoded()` keeps `body-parser`'s limits: `depth` (default 32) and `parameterLimit` (default 1000). Deeper nesting and extra parameters behave like `express@5.3.0` (CVE-2024-45590). proof: `node --test test/native/body.test.mjs` on both targets — Evidence: 2026-12-09 `node --test test/native/body.test.mjs` (both targets): 40-level nesting → 400 `querystring.parse.rangeError`; 1001 params → 413 `parameters.too.many`; 1000 params parse; 0 body streams on express-rs. Holds by construction: Rust only buffers, the real body-parser parses.

## Decisions

- 2026-12-09 (agent, from RX-04): the Express compat suite already passes at 1259/1261 (99.8%) with Express's JS `body-parser` and `serve-static`. Every native stage must keep `node scripts/compat-report.mjs` at that rate; a drop blocks this PRD.

- 2026-12-09 (agent): order rule simplified. Rust runs only the **leading run** of native layers (walked from `app.router.stack` at listen). A native-capable layer after any JS layer just runs as the real JS middleware; no mid-chain FFI stage. Correct order by construction, less code.
- 2026-12-09 (agent): native static serves plain file hits only (≤1 MiB). Ranges, If-Match/If-Unmodified-Since, directories, dot paths, `..`, bad encodings and big files **pass** to the real `serve-static` layer, which stays in the stack. A confirmed miss sets a bit so that layer skips its second `stat`. Content-Type comes from the `mime-types` copy `send` uses (sent to Rust at listen), so `.js` is `text/javascript` as in Express. Options with no native equivalent (`setHeaders`, `extensions`, `fallthrough: false`, unknown keys) keep the layer in JS.
- 2026-12-09 (agent): body stages **buffer in Rust, parse in V8**. Rust reads a body with a known `Content-Length` ≤ `limit`, a default `type` and no `Content-Encoding` before dispatch; JS gets it in one `takeBody()` call, and the real body-parser parses it (V8 `JSON.parse` beats building objects across the FFI, and every body-parser error, option and status stays exact). Over-limit, chunked, encoded or custom-`type` bodies stream as before, so body-parser still answers 413/415.
- 2026-12-09 (agent): CORS preflight headers come from the real `cors` package, run once at listen on a stub OPTIONS request; Rust only replays them (plus the reflected `Access-Control-Request-Headers`). Function, RegExp or array origins and `preflightContinue` stay in JS. Normal responses keep the JS `cors` layer (header-only, cheap).
- 2026-12-09 (agent): compression uses `flate2` 1.1.11 + `brotli` 9.1.5 on the full body, not `async-compression`/`tower-http`: the shim already buffers JS responses until `res.end`, so a stream layer adds code for nothing. Decisions copy `compression` 1.8.2 in its order (filter via mime-db `compressible`, no-transform, Vary, threshold, already encoded, HEAD, negotiator 0.6.5). Known gap: a JS response built with `res.write` and no Content-Length under the threshold stays plain (Express would compress it). Options other than `threshold` keep the JS package.
- 2026-12-09 (agent): known difference: hyper drops `Content-Length: 0` on 204 responses (RFC 9110 §8.6); Node sends it. Applies to every 204, not only CORS.
- 2026-12-09 (João): hard gate: express-rs must not be slower than `express@5.3.0` on any workload. A workload under 1.0x blocks the PRD.
- 2026-12-09 (agent): `express.json()` fast path. For a Rust-buffered body with default options (only `limit` set) and `application/json` with no charset or utf-8, the wrapper runs body-parser's success path itself (BOM strip, empty → `{}`, strict first char, `JSON.parse`). Any other case (bad JSON, other charset, options) runs the real body-parser on the same bytes, so errors stay exact. After a fast parse the request reads as finished (`complete`, `readable = false`), so later parsers skip it like after body-parser (vendored "duplicated middleware" test). Interleaved A/B, 3 rounds, load ~16: express 13,893 RPS; express-rs before 15,649 (1.20x); after 23,473 (1.69x). `takeBody` now copies into a plain Buffer (no finalizer).
- 2026-12-09 (agent): benchmark trap: `npm run check` builds the debug binary. Any manual benchmark after it must rebuild with `npm run build` first; `bench/*.sh` rebuild release themselves.
- 2026-12-09 (agent): agy Neon High review (STEER) found 6 composition bugs; each reproduced red on express-rs and green on express (`test/native/composition.test.mjs`), then fixed: (1) `cors()` before `static`: native static hits now carry the headers `cors` sets on a GET (probed at listen); (2) `json()` fast path checks its own `limit` (Rust buffers up to the largest mount's limit); (3) a stream read clears the buffered body, so a second `json()` cannot re-parse; (4) Rust compresses a JS reply only when the JS `compression()` layer ran for it (`reply(..., compress)`), and never 1xx/204/304/empty bodies; bodies over 256 KiB compress on `spawn_blocking`; (5) native state is per app (`WeakMap`/`WeakSet` on the middleware), so one instance can serve two apps; (6) buffering a body has a timeout (the request timeout) and answers 408, as Node's `requestTimeout` does. Also fixed: `app.listen(cb)` now calls `cb` with `this` = server, as Express does (found through a port-collision flake in `lifetime.test.mjs`). `reply()` takes `&[u8]` (Buffer or Uint8Array). Not taken: removing `matchit`/`addRoute` (the RX-01 bridge tests still use it; an empty-map lookup per request).

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Native static | `app.use(express.static(dir))` → `lib/native.js` `registerNative` at listen → `RustServer.addStatic` → `run_stages` in `src/server.rs` → `src/native/static_files.rs` `serve` | Replaces JS path for marked middleware | AC-1 |
| Native body parse | `app.use(express.json())` → `lib/native.js` `bodyStage` → `RustServer.addBody` → `take_small_body` in `src/server.rs` → `src/native/body.rs` `wants` | Same | AC-3 |
| Native CORS/compression | `app.use(express.cors())`, `app.use(express.compression())` → `lib/native.js` `addStage` → `RustServer.addCors/addCompress` → `run_stages` / reply path in `src/server.rs` → `src/native/{cors,compress}.rs` | Same | AC-4 |

## Execution Phases

#### Phase 1: Native static
**Status:** DONE (2026-12-09)
**Files:** `src/native/static.rs`, `src/native/mod.rs`, `lib/middleware.js`, `test/native/static.test.mjs`, `test/native/order.test.mjs`
**Implementation:** marker detection in `app.use`; native-prefix rule; traversal guard.
- [x] Static served natively and safely, ordering kept. proof: `node --test test/native/static.test.mjs test/native/order.test.mjs` — covers AC-1, AC-2, AC-5.

#### Phase 2: Body parsers, CORS, compression
**Status:** DONE (2026-12-09)
**Files:** `src/native/body.rs`, `src/native/cors.rs`, `src/native/compress.rs`, `test/native/body.test.mjs`, `test/native/cors-compression.test.mjs`
**Implementation:** `async-compression` (or `tower-http` layers if they fit the hyper 1 service without a tower stack rewrite; record the choice under `## Decisions`).
- [x] Body parse limits and CORS/compression behave like Express. proof: `node --test test/native/` — covers AC-3, AC-4, AC-7.

#### Phase 3: Workload benchmarks
**Status:** DONE (2026-12-09)
**Files:** `bench/workloads.sh`, `bench/apps/*.mjs`
**Implementation:** fresh payload per request (AGENTS.md rule); same flags for both servers.
- [x] Three-workload table recorded. proof: `bench/workloads.sh` — covers AC-6.

CPU: AMD Ryzen 9 5900X 12-Core Processor (24 threads), load 21.1; oha -c 100 -z 10s, median of 3 runs (shared desktop, not a quiet machine).

| Workload | express RPS | express-rs RPS | Ratio | p99 express → express-rs (ms) | non-2xx + errors |
|---|---|---|---|---|---|
| Static asset (3.1 KB CSS) | 12570 | 75351 | 5.99x | 15.5 → 4.5 | 0 / 0 |
| JSON POST echo | 14607 | 28716 | 1.97x | 10.3 → 6.4 | 0 / 0 |
| CORS + gzip + JSON + route | 9771 | 22320 | 2.28x | 16.5 → 7.1 | 0 / 0 |

Rerun on commit `575882e` (after the agy composition fixes); the first run on `2ecbe54` gave 5.29x / 1.90x / 2.43x.
