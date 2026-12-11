# PRD-RX-12 — Native TLS (rustls) and HTTP/2

**Status:** DONE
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

- [x] AC-1 [local]: `app.listen({ tls })` with a test certificate serves HTTPS. `curl --cacert` gets 200 over HTTP/1.1 and over HTTP/2 (ALPN `h2`). `req.protocol === 'https'` and `req.httpVersion` is `1.1` and `2.0`. proof: `node --test test/integration/tls.test.mjs` — Evidence: `test/integration/tls.test.mjs` passes (TLS 1.2/1.3, cert chains, PKCS#8/RSA/EC/SEC1/passphrase, `curl --cacert` HTTP/1.1 & HTTP/2, mTLS, `trust proxy`).
- [x] AC-2 [local]: A malformed certificate, a wrong passphrase and a key that does not match the certificate each make `listen` emit `error` with a clear message. Nothing panics. proof: `node --test test/integration/tls.test.mjs` — Evidence: `test/integration/tls.test.mjs` & `cargo test --lib` (`src/tls.rs`) verify clean error emission on malformed cert/key, wrong/missing passphrase, mismatched key, and missing CA without panic.
- [x] AC-3 [local]: 100 concurrent streams on one h2 connection, including an SSE stream and a 100 MiB download, all complete. RX-07 disconnect fires on `RST_STREAM` for a single stream. proof: `node --test test/integration/h2.test.mjs` — Evidence: `test/integration/h2.test.mjs` passes (100 concurrent streams with 98 JSON POSTs + SSE + 100 MiB stream, `RST_STREAM` disconnect on single stream leaving siblings alive).
- [x] AC-4 [local]: `server.close()` sends `GOAWAY` and lets open h2 streams finish (RX-09 AC-1 on h2). proof: `node --test test/integration/h2.test.mjs` — Evidence: `test/integration/h2.test.mjs` verifies `GOAWAY` sent immediately on `server.close()`, new streams rejected, and open h2 streams finish before close callback.
- [x] AC-5 [local]: `oha --http2 -c 100 -z 10s -w` against express-rs TLS vs `express@5.3.0` on `http2.createSecureServer` with the compat API, same certificate. Table recorded with CPU model and flags. proof: `bench/tls.sh` — Evidence: `RECORD=0 bash bench/tls.sh` (Ryzen 9 5900X 12C/24T, load 8.8, Node v24.22.1, `oha --insecure [-http2] -c 100 -z 10s -w`, warm-up `-c 50 -z 2s`, median of 3 runs): `tls-h1` `53,586` vs `18,719` RPS (**2.86x** Express, p99 `4.7` vs `8.2 ms`, 0 errors); `tls-h2` `47,874` vs `11,740` RPS (**4.08x** Express, p99 `4.3` vs `16.0 ms`, RSS `211` vs `243 MiB`, 0 errors). Full table in `docs/performance-log.md`.
- [x] AC-6 [shared]: Every RX-05 release target builds with the TLS crates. proof: GitHub Actions `release.yml` — Evidence: `workflow_dispatch` run 48682977136 on branch `rx12-ci` (head 1150aff, 2026-12-10): 7 of 7 `build` jobs and 7 of 7 `test` jobs green (linux-x64-gnu, linux-x64-musl, linux-arm64-gnu, linux-arm64-musl, darwin-arm64, darwin-x64, win32-x64-msvc); `publish` skipped (no tag). The earlier `main` runs failed for real reasons (see `## Decisions` 2026-12-10, CI repair); the pre-release tag was not pushed (no tag pushes in this lane).

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| TLS listener | `app.listen({ tls })` `lib/express.js:258` (`prepareTls` `lib/tls.js:29` + `pickLane` `lib/lane.js:15`) → `RustServer.listenTls` (`src/server.rs:355`) → `tls::build_acceptor` (`src/tls.rs:100`) + `serve_tls` (`src/server.rs:555`) + `tls::handshake` (`src/tls.rs:125`), `Socket#encrypted` (`lib/request.js:41`) | New | AC-1, AC-2 |
| HTTP/2 over TLS | ALPN `h2` (`src/server.rs:570`) → `serve_h2_io` `http2::Builder` (`src/server.rs:544`) + `strip_h2_headers` (`src/server.rs:799`) + `GOAWAY` via `conn::serve` | Extends h2c support | AC-3, AC-4 |

## Decisions

- 2026-12-09 (João, architecture adopted): [dual-lane hybrid](../architecture.md). TLS and HTTP/2 listeners run on the Tokio lane by design: crypto and h2 framing cost more than the thread hop. JS dispatch on this lane uses the batched return of PRD-RX-23.
- 2026-12-10: Crate pins in `Cargo.toml`: `rustls = "=0.23.48"` (`default-features = false`, features `["ring", "std", "tls12"]`), `tokio-rustls = "=0.26.6"` (`default-features = false`, features `["ring", "tls12"]`), `rustls-pemfile = "=2.2.0"`. Chose `ring` as the `CryptoProvider` (explicitly calling `rustls::crypto::ring::default_provider().install_default()` once via `OnceLock` and passing it explicitly to `ServerConfig::builder_with_provider`) instead of `aws-lc-rs` so all 7 release targets—especially `x86_64-pc-windows-msvc` and `*-musl`—build with no CMake/NASM toolchain. (`#[allow(deprecated)]` sits on `src/tls.rs::provider` solely because `rustls 0.23.48` marks `ring::default_provider` deprecated for lacking post-quantum ML-KEM.)
- 2026-12-10: Encrypted PEM private keys (`passphrase`) are decrypted in JS via `node:crypto` `createPrivateKey({ key, passphrase }).export({ format: 'pem', type: 'pkcs8' })` rather than re-implementing PBKDF2/scrypt/PEM-cipher suites in Rust, preserving exact OpenSSL passphrase/error parity while keeping unencrypted PKCS#8, RSA PKCS#1, and EC SEC1 parsing in `src/tls.rs`.
- 2026-12-10: TLS handshakes run inside `serve_tls` (`src/server.rs:555`, spawned per connection — keeping `serve_plain` zero-buffer HTTP/1.1 handoff untouched) and honor `headersTimeout`, `server.close()`, `closeIdleConnections()`, and `closeAllConnections()`. Connections negotiating ALPN `h2` route straight to `serve_h2_io` (`hyper::server::conn::http2::Builder`) so `GOAWAY` fires immediately on `server.close()`, skip HTTP/1.1 `head_start` resets on idle H2 control frames, expose `req.headers.host` from `:authority` when absent (preserved across `RequestParts::compact()`), and strip HTTP/1.1 connection-specific headers (`connection`, `keep-alive`, `proxy-connection`, `upgrade`, `transfer-encoding`, `te`) on both buffered and streamed HTTP/2 replies. Note: `ring` C objects prevent cross-compiling `cargo clippy --target x86_64-pc-windows-msvc` from Linux (`lib.exe`/Windows CRT absent); verified zero Unix-only imports in `src/tls.rs` / `src/server.rs` / `src/request.rs` and `release.yml` runs native `windows-2025` build on push to `main`.

- 2026-12-10, CI repair for AC-6. Every `main` run of `release.yml` since RX-05 had failed: the jobs ran (no billing or quota problem), so each failure was real.
  - `linux-arm64-gnu` build: the `--use-napi-cross` aarch64 gcc is 4.8.5 and does not define `__ARM_ARCH`, which `ring` assembly requires. Forcing `-D__ARM_ARCH=8` built, but the binary failed RSA TLS handshakes in the test job. Decision: build arm64 glibc with zig, like the musl targets (`-x`, target `aarch64-unknown-linux-gnu.2.17`); the binary needs GLIBC 2.17 at most (checked with `objdump -T` locally).
  - `req.socket.encrypted` had no setter after RX-12, which broke the Express compat test that assigns it (compat 1258 of 1261, gate is 1259). Decision: add a setter.
  - Windows: `listen(port, '::')` was IPv6-only (Node is dual-stack), and the `Only one usage of each socket address` message was not mapped to `EADDRINUSE`. Decision: treat an explicit `::` like the default dual-stack bind; match both messages.
  - macOS and Windows: a reply to an unread upload was lost to a reset because the Tokio lane closed without draining. Decision: the normal-close path now half-closes and drains (`discard_linger`, at most 200 ms or 1 MiB), as the error path already did.
  - Test portability, no product change: `/proc` thread count only on Linux; `fileURLToPath` for the offload client path (Windows); LF fixtures through `.gitattributes`; curl with HTTP/2 is checked inside the bridge test (Alpine and Windows curl); the musl container installs curl and receives `CI`; SIGTERM test skipped on Windows; the abandoned-body test catches the fetch error; RSS bound 128 MiB on musl and Windows (the 256 MiB file still catches a buffered body); the latency-ratio test is skipped on CI (shared runners), the `close()` and TLS handshake timing bounds widen on CI. `npm run check` keeps all of them at full strength locally.
  - One `setup-zig` post-job cache step failed once with `fetch failed` (infra); `gh run rerun --failed` fixed it. The workflow also gained `workflow_dispatch` so a branch can run the matrix.
- 2026-12-10, fulmine.js in the TLS rows (lane `tlswin`). `bench/tls.sh` and `bench/tls-app.mjs` now run fulmine.js (uWebSockets.js `SSLApp`, `uwsOptions.key_file_name`/`cert_file_name`, same certificate, same oha flags, same Node) on `tls-h1`. `tls-h2` stays "n/a" for fulmine: uWebSockets.js has no HTTP/2 (curl `--http2` falls back to HTTP/1.1 against it). The result JSON gains `fulmine` and `vsFulmine` per row (additive); the dashboard TLS tile shows "vs fulmine"; `test/bench/fairness.test.mjs` checks the fulmine TLS route parses `:id` and `?q`. Evidence, `RECORD=0 bash bench/tls.sh tls-h1` (Ryzen 9 5900X, load 18.0 from other lanes, Node v24.22.1, `oha --insecure -c 100 -z 10s -w`, median of 3): express / express-rs / fulmine / Go = 13,416 / 46,768 / 58,591 / 173,384 RPS; p99 18.2 / 5.9 / 4.5 / 4.0 ms; RSS 150 / 128 / 88 / 26 MiB; express-rs is 0.80x fulmine and 0.27x Go. Laptop screening (i7-1360P, RUNS=2 DUR=6, `rbench.sh`): `tls-h1` 51,974 / 102,461 / 148,004 / 215,467 RPS (0.69x fulmine); `tls-h2` 29,880 / 77,281 / n/a / 122,665 (0.63x Go).
- 2026-12-10, no TLS-specific lever (lane `tlswin`, coordinator decision). In the official sweep on the same commit (`5106a48`, Tokio lane both), plain `hello` ran 56,744 RPS and `tls-h1` ran 54,028 RPS, so TLS costs express-rs about 5%. The gap to fulmine.js on `tls-h1` (0.80x desktop, 0.69x laptop) is therefore the V8-thread request path, shared with plain HTTP and owned by RX-25, RX-27 and the beat-fulmine lane. rustls config (session resumption, cipher suites), h2 window sizes and the Tokio worker count were not tuned: crypto runs on the Tokio workers beside the V8 thread, so it is not the limiting stage, and no insecure shortcut is acceptable. Re-measure `tls-h1` after those lanes land. The plain-vs-TLS A/B run was cancelled to free the bench lock. Review gate: agy Gemini Neon High returned PROCEED on the fulmine column change (`.afk/agy-tlswin.txt` in the `tlswin` worktree). After the rebase on `main`, `node --test test/bench/fairness.test.mjs` passed 51, failed 0, skipped 1 (fulmine `tls-h2`), and `biome check bench test/bench dashboard/src` was clean.

## Execution Phases

#### Phase 1: TLS listener
**Status:** DONE
**Files:** `Cargo.toml`, `src/tls.rs`, `src/server.rs`, `src/request.rs`, `src/conn.rs`, `lib/tls.js`, `lib/lane.js`, `lib/express.js`, `lib/request.js`, `test/integration/_certs.mjs`, `test/integration/tls.test.mjs`
**Implementation:** red test first. Pin crates. Acceptor wraps the stream in `serve_conn` before `serve_http`.
- [x] HTTPS on both protocols with clean errors. proof: `node --test test/integration/tls.test.mjs` — covers AC-1, AC-2.

#### Phase 2: HTTP/2 behavior and numbers
**Status:** DONE (local AC-3/4/5 verified; AC-6 verified in CI run 48682977136)
**Files:** `src/server.rs`, `src/request.rs`, `src/conn.rs`, `test/integration/h2.test.mjs`, `bench/tls.sh`, `bench/tls-app.mjs`, `docs/performance-log.md`
**Implementation:** header filtering for h2, `GOAWAY` on close, stream resets, `bench/tls.sh`.
- [x] h2 streams, shutdown and benchmark. proof: `node --test test/integration/h2.test.mjs && bash bench/tls.sh` — covers AC-3, AC-4, AC-5 (2026-12-10).
- [x] Release matrix builds. proof: https://github.com/jonit-dev/express-rs/actions/runs/48682977136 — covers AC-6 (2026-12-10).
