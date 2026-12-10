# PRD-RX-11 — Production Hardening: Panic Isolation, Proxies, Security Semantics

**Status:** NOT STARTED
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

- [ ] AC-1 [local]: A panic in a JS-called export throws `ERR_RX_PANIC` in JS. The process stays up and serves the next request. proof: `cargo build --features test-hooks && node --test test/integration/panic.test.mjs` — Evidence: pending.
- [ ] AC-2 [local]: A panic during request handling reaches the app's error middleware as an `Error`, and the client gets that middleware's response. proof: `node --test test/integration/panic.test.mjs` — Evidence: pending.
- [ ] AC-3 [local]: A panic in a connection task returns 500 to that client, and 1,000 parallel requests on other connections all succeed. proof: `node --test test/integration/panic.test.mjs` — Evidence: pending.
- [ ] AC-4 [local]: The release build has no `__panic` symbol. proof: `npm run build && ! nm -D express-rs.*.node | grep -q __panic` — Evidence: pending.
- [ ] AC-5 [local]: `req.ip`, `req.ips`, `req.protocol`, `req.hostname` and `req.secure` match `TARGET=express` for `trust proxy` values `false`, `true`, `1`, `'loopback'` and a CIDR list, with spoofed and chained `X-Forwarded-For`, and an IPv4-mapped client address. proof: `node --test test/integration/trust-proxy.test.mjs` on both targets — Evidence: pending.
- [ ] AC-6 [local]: A route `/:a-:b` and a 50,000-char path with many `-` segments return in under 10 ms (no ReDoS). `qs`-style `a[b][c]...` nested 1,000 levels deep is capped at the `urlencoded` depth limit. Both behave like `TARGET=express`. proof: `node --test test/integration/security.test.mjs` — Evidence: pending.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Panic → JS error | any `#[napi]` export → `catch_unwind` → JS `Error` → `next(err)` (fill `file:line`) | Replaces process abort | AC-1, AC-2 |
| Connection task isolation | `accept_loop` spawn `src/server.rs` → `catch_unwind` | Replaces dropped connection with bare 500 | AC-3 |
| Proxy-aware req fields | Express `req.ip` → `proxy-addr` → `lib/request.js` `Socket` | Unchanged path, now tested | AC-5 |

## Execution Phases

#### Phase 1: Panic isolation
**Status:** NOT STARTED
**Files:** `src/request.rs`, `src/server.rs`, `Cargo.toml` (`test-hooks` feature), `test/integration/panic.test.mjs`
**Implementation:** red test first with the test hook. Then the attribute on each export and the task guard.
- [ ] No panic kills the process. proof: `node --test test/integration/panic.test.mjs` and the `nm` check — covers AC-1..AC-4.

#### Phase 2: Proxy and security parity
**Status:** NOT STARTED
**Files:** `lib/request.js` (fixes only), `test/integration/trust-proxy.test.mjs`, `test/integration/security.test.mjs`
**Implementation:** dual-target tests. Fix only what fails.
- [ ] Proxy fields and security limits match Express. proof: `node --test test/integration/ && TARGET=express node --test test/integration/` — covers AC-5, AC-6.
