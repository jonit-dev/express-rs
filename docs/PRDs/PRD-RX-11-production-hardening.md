# PRD-RX-11 — Production Hardening: Panic Isolation, Proxies, Security Semantics

**Status:** DONE (2026-12-09)
**Priority:** P1 for AC-1..AC-3 (a Rust panic must not kill the Node process). P2 for the rest.
**Complexity:** 3 (LOW) — 1–5 files (+1), security boundary review (+2 judged); risk override: HIGH review for the panic and proxy paths (security boundary).
**Owner:** Agent
**Depends on:** PRD-RX-02. AC-6 waits for PRD-RX-03 (native `urlencoded`).

## Context

- **Panics.** No `#[napi]` export uses `catch_unwind`. A panic inside a JS-called export (`reply`, `header`, `headers`, `readBody`) unwinds across the FFI, which aborts the process. A panic in a Tokio connection task is caught by Tokio, but the request then gets a bare 500 with no JS error. Today's `unwrap()`s (for example `handlers.read().unwrap()`) panic if the lock is poisoned.
- **Trust proxy.** express-rs reuses Express's own `req.ip`, `req.ips`, `req.protocol`, `req.hostname` and `req.secure`. They read `req.socket.remoteAddress`, `req.socket.encrypted` and the `X-Forwarded-*` headers through `proxy-addr`, honoring `app.set('trust proxy', ...)`. The logic is correct by construction. The risk is our `Socket` facade: IPv4-mapped IPv6 (`::ffff:1.2.3.4`), `remoteAddress` after a disconnect, and `encrypted` once TLS exists (RX-12). Nothing tests these.
- **Express 5 security semantics.** The router is Express 5.3.0's own, so `path-to-regexp` v8 (no inline regex, ReDoS-safe) is inherited. RX-03's native `urlencoded()` replaces `body-parser` and must keep its `depth` limit (default 32) and `parameterLimit` (1000). That is the CVE-2024-45590 fix. RX-03 now has an AC for it (AC-7). This PRD only proves the inherited parts hold.

## Solution

- Add `#[napi(catch_unwind)]` to every `#[napi]` export in `src/`. A panic becomes a JS `Error` with `code: 'ERR_RX_PANIC'`. Inside the request path that error reaches `next(err)`, so Express error middleware handles it.
- Replace `RwLock` `unwrap()` on the request path with poison recovery (`into_inner`) or a 503.
- Catch panics in the per-connection task with `FutureExt::catch_unwind` (`futures-util` is already a transitive dependency; add it as a direct pin only if needed, record under `## Decisions`). Log the panic once to stderr, answer 500, keep the process alive.
- A test-only export `__panic(where)` triggers a panic in each path. It compiles only with a `test-hooks` Cargo feature, so release builds do not ship it.
- Trust proxy: tests only, plus fixes in `lib/request.js` if they fail.

## Non-Goals

- Parsing `X-Forwarded-*` in Rust. Express's JS path is lazy, correct and already reached only when the app reads `req.ip`. A Rust copy would duplicate `proxy-addr`. Revisit only if a profile shows it hot.
- HAProxy PROXY protocol. Backlog in `ROADMAP.md`.
- Compression (RX-03), TLS (RX-12).

## Acceptance Criteria

- [x] AC-1 [local]: A panic in a JS-called export throws `ERR_RX_PANIC` in JS. The process stays up and serves the next request. proof: `cargo build --features test-hooks && node --test test/integration/panic.test.mjs` — Evidence (2026-12-09): red first: with `__panic` and no `catch_unwind` the test process aborted (`fatal runtime error: failed to initiate panic`). Green: `npx napi build --platform --features test-hooks` then `node --test test/integration/panic.test.mjs` gives 4 pass, 0 fail, 0 skipped. `TARGET=express node --test test/integration/panic.test.mjs` skips all 4 with a reason. Default debug build (no hook) skips them with the build hint.
- [x] AC-2 [local]: A panic during request handling reaches the app's error middleware as an `Error`, and the client gets that middleware's response. proof: `node --test test/integration/panic.test.mjs` — Evidence (2026-12-09): same run as AC-1; the route handler throws `ERR_RX_PANIC`, the error middleware answers 418 with `{code:'ERR_RX_PANIC', isError:true}`, a repeat request is also 418.
- [x] AC-3 [local]: A panic in a connection task returns 500 to that client, and 1,000 parallel requests on other connections all succeed. proof: `node --test test/integration/panic.test.mjs` — Evidence (2026-12-09): same run as AC-1; `__panic('connection')` arms a panic in the next request's connection task, that request gets 500, then 1,000 parallel `fetch` calls all return 200.
- [x] AC-4 [local]: The release build has no `__panic` symbol. proof: `npm run build && ! nm -D express-rs.*.node | grep -q __panic` — Evidence (2026-12-09): `npm run build` (release, 33 s) then `nm -D express-rs.*.node | grep -c __panic` printed 0. That check alone is weak: the release profile strips symbols and napi exports only `napi_register_module_v1`, so it passes with or without the hook. Stronger check: `strings express-rs.*.node | grep -c '__panic\|test-hooks'` printed 0.
- [x] AC-5 [local]: `req.ip`, `req.ips`, `req.protocol`, `req.hostname` and `req.secure` match `TARGET=express` for `trust proxy` values `false`, `true`, `1`, `'loopback'` and a CIDR list, with spoofed and chained `X-Forwarded-For`, and an IPv4-mapped client address. proof: `node --test test/integration/trust-proxy.test.mjs` on both targets — Evidence: 2026-12-09, `node --test test/integration/trust-proxy.test.mjs` and `TARGET=express node --test test/integration/trust-proxy.test.mjs`: 6 pass, 0 fail on each. 6 trust values (`false`, `true`, `1`, `'loopback'`, a CIDR list that covers the peer, a CIDR list that does not) x 3 client addresses (`127.0.0.1`, `::1`, `::ffff:127.0.0.1`, server on `::`) x 7 header sets (none, spoofed and chained `X-Forwarded-For`, `X-Forwarded-Proto/Host`, IPv4-mapped and invalid entries) = 126 requests per target, each compared field by field (`ip`, `ips`, `protocol`, `hostname`, `secure`, `socket.remoteAddress`, `socket.remoteFamily`) with real express in the same process. Green on the first run: no fix needed in `lib/request.js`. Mutation check: stripping `::ffff:` from `Socket.remoteAddress` turned 6 of 6 tests red.
- [x] AC-6 [local]: A route `/:a-:b` and a 50,000-char path with many `-` segments return in under 10 ms (no ReDoS). `qs`-style `a[b][c]...` nested 1,000 levels deep is capped at the `urlencoded` depth limit. Both behave like `TARGET=express`. proof: `node --test test/integration/security.test.mjs` — Evidence: 2026-12-09, `node --test test/integration/security.test.mjs` and `TARGET=express node --test test/integration/security.test.mjs`: 25 pass, 0 fail on each. `/:a-:b` with 10,000-char dash paths matches express byte for byte; 50,000-char paths answer in a median under 10 ms (measured 0.4 to 1.6 ms). `urlencoded` (qs) 1,000 levels deep with `extended: true` gives 400 `querystring.parse.rangeError` like express; depth 32 passes, 33 fails; `depth` and `parameterLimit` options and 1,001 params (413) match express, for Rust-buffered and streamed bodies, small and 600 KB. No fix needed: `urlencoded` has no native fast path in `lib/native.js`, so real body-parser runs on every body. OPEN, not met: Node answers 431 to a 50,000-char request line, express-rs answers 200 and routes it. The 431 test asserts 431 on both targets and runs as `todo` on express-rs (red: `200 !== 431`) until the Rust header cap lands. Tick this AC only when that test passes without `todo`. 2026-12-09 (orchestrator): `src/server.rs` `accept_loop` sets `http1().max_buf_size(16 KiB)` (`MAX_HEAD`); hyper answers 431 and no route runs. `todo` removed: `node --test test/integration/security.test.mjs` 25/25 on express-rs and on `TARGET=express`. `npm run check` 111/111 express-rs, 100/100 express; compat 1259/1261.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Panic → JS error | any `#[napi(catch_unwind)]` export (`src/request.rs`, `src/server.rs`, `src/panic.rs:30`) → JS `Error`, re-coded `ERR_RX_PANIC` by `lib/panic.js` → Express router → `next(err)` | Replaces process abort | AC-1, AC-2 |
| Connection task isolation | `accept_loop` `service_fn` → `guarded` (`src/server.rs:353`) → `FutureExt::catch_unwind` | Replaces dropped connection with bare 500 | AC-3 |
| Proxy-aware req fields | Express `req.ip` → `proxy-addr` → `lib/request.js` `Socket` | Unchanged path, now tested | AC-5 |

## Execution Phases

#### Phase 1: Panic isolation
**Status:** DONE (2026-12-09)
**Files:** `src/request.rs`, `src/server.rs`, `src/panic.rs` (new), `lib/panic.js` (new), `lib/express.js`, `Cargo.toml` (`test-hooks` feature, `futures-util`), `test/integration/panic.test.mjs`
**Implementation:** red test first with the test hook. Then the attribute on each export and the task guard.
- [x] No panic kills the process. Gate (2026-12-09): `npm run check` exit 0; `node scripts/compat-report.mjs` printed `1259/1261 passed`. proof: `node --test test/integration/panic.test.mjs` and the `nm` check — covers AC-1..AC-4.

#### Phase 2: Proxy and security parity
**Status:** DONE (2026-12-09)
**Files:** `lib/request.js` (fixes only), `test/integration/trust-proxy.test.mjs`, `test/integration/security.test.mjs`
**Implementation:** dual-target tests. Fix only what fails.
- [x] Proxy fields and security limits match Express. proof: `node --test test/integration/ && TARGET=express node --test test/integration/` — covers AC-5, AC-6. Gate (2026-12-09): `npx biome check .` clean; `npm test` 0 fail on both targets; `node scripts/compat-report.mjs` 1259/1261 (run from a copy outside `.claude/`, see Decisions).

## Decisions

- 2026-12-09: napi 3.17 codes a caught panic `GenericFailure`, the same code as `Error::from_reason`, and `panic_to_error` cannot take a custom code. So `ERR_RX_PANIC` is set in JS. A chained panic hook (`src/panic.rs`) marks the panicking thread; `takePanic()` reads and clears the mark; `lib/panic.js` wraps every addon export (functions, class methods and getters, not constructors) in try/catch and re-codes the Error when the mark is set. Cost: one extra JS frame per FFI call. The RX-03 benchmark gates were NOT re-run (bench is out of scope for this lane): re-run them before release.
- 2026-12-09: `futures-util` is now a direct pin (`=0.3.34`, `default-features = false`, `std`), the version already in `Cargo.lock`, for `FutureExt::catch_unwind`. No new crate in the build.
- 2026-12-09: `__panic(where)` has two places: `"export"` panics in the export itself, `"connection"` arms a one-shot panic at the start of the next request's connection task. It lives behind the `test-hooks` feature; a debug or release build without the feature has neither the export nor the arming code.
- 2026-12-09: the panic test needs a hook build, so it skips with a hint in a normal `npm run check` run. To run it: `npx napi build --platform --features test-hooks`, run the test, then `npx napi build --platform` to restore the generated `index.js`/`index.d.ts` (the hook build adds `__panic` to `index.d.ts`).
- 2026-12-09: panics inside a tokio task other than the request service (for example `read_body`'s spawned body pump) are caught by tokio and drop that task only; they are not re-coded. `RustServer`/`Request` constructors are not wrapped by `lib/panic.js` (`new RustServer()` cannot panic today).
- 2026-12-09: the proxy test uses real express in the same process as the oracle, so it checks express-rs on both `npm test` targets. With `TARGET=express` it compares express with itself and only proves the test runs.
- 2026-12-09: AC-6 stays OPEN. Node caps the request line plus headers at 16 KB and answers 431; hyper accepts a 50,000-char path and the app routes it (200), so the header-size DoS cap is absent. The builder lane may not change Rust. Needed change in `src/server.rs` (`accept_loop`, near `auto::Builder::new`): set `.http1().max_buf_size(16 * 1024)` (hyper answers 431 for an oversized request head), then remove `todo` from the 431 test in `test/integration/security.test.mjs`, then tick AC-6. Not re-scoped: no decision from João exists to defer parity, so no deferral is recorded.
- 2026-12-09: `node scripts/compat-report.mjs` run inside `.claude/worktrees/...` prints 800/808: the `send` dotfiles rule rejects the `.claude` path segment, so `res.download` tests fail and the run stops. Run from a copy at a non-dot path to get 1259/1261. Not a code fault.
- 2026-12-09 (orchestrator): AC-6 closed with the 16 KiB head cap. hyper's `max_buf_size` also bounds its read buffer for bodies; the 256 MiB upload and backpressure tests still pass, and the upload throughput check is recorded in PRD-RX-13 runs.
- 2026-12-10 (audit napi-unsafe-2, CONFIRMED on the Tokio lane only): `accept_loop` did `continue` on every `accept()` error. While the process is out of descriptors (EMFILE / ENFILE) the backlog stays readable and `accept()` fails at once, so one Tokio thread spun at 100 percent (1.99 s of CPU in 2 s with `ulimit -n 128` and 400 idle sockets). The libuv lane is not affected (libuv's emfile trick accepts and drops the surplus connection) and real Express does not spin either. Fix: sleep `ACCEPT_BACKOFF` (10 ms) after an `accept()` error, except `ConnectionAborted` and `ConnectionReset` (a peer that left before accept), as hyper-util does; the loop serves new connections as soon as descriptors free up. Proof: `test/integration/accept-emfile.test.mjs` (child under `ulimit -n 128`, CPU from `/proc/<pid>/stat`, then a request must answer 200 after the idle sockets close). Red before (server used 1.99 s of CPU), green after, on the default lane, `LANE=uv` and `TARGET=express`.
- 2026-12-10 (audit express-drift-4, CONFIRMED on both lanes): hyper accepts any token as a request method, so `post /x` reached the router (404 or a handler) where Node (llhttp) answers 400. Node answers 400 to every method outside `http.METHODS`, so `FOO /x` is refused too. Fix: `refuse_method()` in `src/server.rs`, called first in both lanes' `handle`, answers 400 with `Connection: close` for an HTTP/1 method that is not in `NODE_METHODS` (GET and POST skip the table lookup). HTTP/2 is unchanged (Node http2 does not check). Proof: `test/integration/method-token.test.mjs` (`post`, `Post`, `get`, `GeT`, `FOO`, `PO(ST`, `PO@ST` give 400; `POST` routes); red before on both lanes, green after on the default lane, `LANE=uv` and `TARGET=express`.
