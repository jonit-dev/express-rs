# PRD-RX-12 — Native TLS (rustls) and HTTP/2

**Status:** NOT STARTED
**Priority:** P2 — raised 2026-12-09: TLS is a workload where `fulmine.js` cannot scale (µWS runs TLS on the JS thread), so it is a direct beat-fulmine row. Most deployments still end TLS at a proxy (ALB, Cloudflare, Nginx). This serves direct-to-origin and internal zero-trust services. It is also a differentiator against `ultimate-express`.
**Complexity:** 6 (MEDIUM) — 1–5 files (+1), new TLS module (+2), new pinned crates across the build boundary for 7 targets (+2), certificate handling (+1 judged); risk override: HIGH review (security boundary: certificates and private keys).
**Owner:** Agent
**Depends on:** PRD-RX-08 (HTTP/2 streams use the streaming body), PRD-RX-09 (shutdown with h2 `GOAWAY`), PRD-RX-05 (the release matrix must build the new crates).

## Context

`hyper` is built with the `http1` and `http2` features, and `auto::Builder` already serves cleartext HTTP/2 (h2c prior knowledge). There is no TLS, so browsers cannot use HTTP/2. On Express, users write `https.createServer({ key, cert }, app)` or `http2.createSecureServer`. After RX-10, that call works but runs on Node `http`/`https`, not on the Rust core.

## Solution

- **API:** `app.listen({ port, host, tls: { key, cert, ca?, passphrase? } }, cb)`. Accept the same PEM `Buffer`/`string` values that `https.createServer` takes. Do not intercept `https.createServer(opts, app)`: it keeps working on Node through RX-10, and the README says how to switch.
- **Crates:** `rustls` with the `ring` provider (no C toolchain on Windows, unlike `aws-lc-rs`), `tokio-rustls`, `rustls-pemfile`. Exact pins after checking crates.io on the day. Record pins and the provider choice under `## Decisions`.
- **ALPN:** offer `h2` and `http/1.1`. `auto::Builder` picks the protocol. `req.httpVersion` reports `2.0` on h2.
- **Socket facade:** `req.socket.encrypted === true` on TLS, so Express `req.protocol` and `req.secure` report `https` (RX-11 AC-5 extends to this).
- **HTTP/2 rules:** connection-specific headers (`Connection`, `Keep-Alive`, `Transfer-Encoding`) set by middleware are dropped for h2 responses instead of failing the stream, like Node's compat layer.
- **Certificate reload:** out of scope. Users restart or run two servers.

## Non-Goals

- HTTP/3/QUIC. Client certificate auth beyond `ca` + `requestCert`. ACME/Let's Encrypt. SNI with multiple certificates.
- Server push (deprecated in browsers).

## Acceptance Criteria

- [ ] AC-1 [local]: `app.listen({ tls })` with a test certificate serves HTTPS. `curl --cacert` gets 200 over HTTP/1.1 and over HTTP/2 (ALPN `h2`). `req.protocol === 'https'` and `req.httpVersion` is `1.1` and `2.0`. proof: `node --test test/integration/tls.test.mjs` — Evidence: pending.
- [ ] AC-2 [local]: A malformed certificate, a wrong passphrase and a key that does not match the certificate each make `listen` emit `error` with a clear message. Nothing panics. proof: `node --test test/integration/tls.test.mjs` — Evidence: pending.
- [ ] AC-3 [local]: 100 concurrent streams on one h2 connection, including an SSE stream and a 100 MiB download, all complete. RX-07 disconnect fires on `RST_STREAM` for a single stream. proof: `node --test test/integration/h2.test.mjs` — Evidence: pending.
- [ ] AC-4 [local]: `server.close()` sends `GOAWAY` and lets open h2 streams finish (RX-09 AC-1 on h2). proof: `node --test test/integration/h2.test.mjs` — Evidence: pending.
- [ ] AC-5 [local]: `oha --http2 -c 100 -z 10s -w` against express-rs TLS vs `express@5.3.0` on `http2.createSecureServer` with the compat API, same certificate. Table recorded with CPU model and flags. proof: `bench/tls.sh` — Evidence: pending.
- [ ] AC-6 [shared]: Every RX-05 release target builds with the TLS crates. proof: GitHub Actions `release.yml` on a pre-release tag — actor: agent pushes the tag — Evidence: pending.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| TLS listener | `app.listen({ tls })` `lib/express.js` → `RustServer.listen` → `src/tls.rs` acceptor (fill `file:line`) | New | AC-1, AC-2 |
| HTTP/2 over TLS | ALPN `h2` → `auto::Builder` | Extends h2c support | AC-3, AC-4 |

## Decisions

- 2026-12-09 (João, architecture adopted): [dual-lane hybrid](../architecture.md). TLS and HTTP/2 listeners run on the Tokio lane by design: crypto and h2 framing cost more than the thread hop. JS dispatch on this lane uses the batched return of PRD-RX-23.

## Execution Phases

#### Phase 1: TLS listener
**Status:** NOT STARTED
**Files:** `Cargo.toml`, `src/tls.rs`, `src/server.rs`, `lib/express.js`, `lib/request.js`, `test/integration/tls.test.mjs`
**Implementation:** red test first. Pin crates. Acceptor wraps the stream before `serve_connection`.
- [ ] HTTPS on both protocols with clean errors. proof: `node --test test/integration/tls.test.mjs` — covers AC-1, AC-2.

#### Phase 2: HTTP/2 behavior and numbers
**Status:** NOT STARTED
**Files:** `src/server.rs`, `test/integration/h2.test.mjs`, `bench/tls.sh`
**Implementation:** header filtering for h2, `GOAWAY` on close, stream resets.
- [ ] h2 streams, shutdown and benchmark. proof: `node --test test/integration/h2.test.mjs && bench/tls.sh` — covers AC-3, AC-4, AC-5.
- [ ] Release matrix builds. proof: Actions run URL — covers AC-6.
