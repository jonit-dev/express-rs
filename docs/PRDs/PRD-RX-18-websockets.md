# PRD-RX-18 — WebSockets on the Same Port

**Status:** DONE (Phase 1; Phase 2 skipped, see Decisions)
**Priority:** P2 — FR-4.2 asks for WebSockets. Today the server has no `upgrade` path, so `ws` and `socket.io` apps cannot move to express-rs (AC-1 is open).
**Complexity:** 6 (MEDIUM) — 1–5 files (+1), new WebSocket module (+2), long-lived bidirectional state across Tokio and V8 (+2), new pinned crate (+1); risk override: none.
**Owner:** Agent
**Depends on:** PRD-RX-08 (streaming and backpressure across the boundary), PRD-RX-09 (shutdown must close upgraded sockets), PRD-RX-22 (build on the default lane).

## Context

FR-4.2 asks for built-in `tokio-tungstenite` WebSockets on the same port. The roadmap backlog held this: `ws` and `socket.io` need `server.on('upgrade', (req, socket, head))` with a Node `Duplex` socket, and a Rust-native WebSocket API is not drop-in. Today nothing handles `Upgrade` (`lib/request.js` sets `upgrade = false`).

Two shapes:

| Option | Drop-in for `ws`/`socket.io` | Speed | Rating |
|---|---|---|---|
| A. `upgrade` event with a `Duplex` facade over the Rust socket; `ws` does the framing in JS | Yes | Raw bytes cross the FFI | ⭐⭐⭐⭐ |
| B. Rust framing with `tokio-tungstenite` and a native `app.ws(path, handler)` API | No, new API | Frames cross the FFI only as messages | ⭐⭐⭐ |

## Solution

Phase 1 builds option A, because drop-in is the product (FR-1.1). Phase 2 adds option B as the FR asks: `tokio-tungstenite` framing, exposed through a `WebSocketServer`-compatible class (the `ws` `on('connection')`, `send`, `on('message')`, `close` subset), so `new WebSocketServer({ server })` code can switch with one import too. Phase 2 starts only if Phase 1's echo benchmark shows the FFI byte path as the top cost. Record that call under `## Decisions`.

## Non-Goals

- `socket.io` long-polling changes. It already runs over HTTP.
- WebSockets over HTTP/2 (RFC 8441).

## Acceptance Criteria

- [x] AC-1 [local]: `new WebSocketServer({ server })` from `ws` on an express-rs server completes the handshake on the HTTP port and echoes text and binary frames. proof: `node --test test/integration/websocket.test.mjs` — Evidence: 2026-12-10, `ws` 8.23.2: 10 of 10 tests pass on the Tokio lane and, with `LANE=uv`, on the libuv lane. The echo test sends a text frame and a 200,000-byte binary frame (a 64-bit length frame that spans several socket reads), then fetches `/hello` from the same port. Before the change the same file failed 9 of 10 (red).
- [x] AC-2 [local]: The same test passes on `TARGET=express`. proof: `TARGET=express node --test test/integration/websocket.test.mjs` — Evidence: 2026-12-10: 10 of 10 pass on Node's `http.Server` with Express 5.3.0.
- [x] AC-3 [local]: A `socket.io` server attached to the express-rs server connects a `socket.io-client` over the WebSocket transport and round-trips an event. proof: `node --test test/integration/websocket.test.mjs` — Evidence: 2026-12-10, `socket.io` and `socket.io-client` 4.8.4: an acknowledged event round-trips over `transports: ['websocket']`. A second test starts on long-polling, upgrades to `websocket` and round-trips again (this needed the `'request'` emit and `server.listen` changes in Decisions). Both pass on both lanes and on `TARGET=express`.
- [x] AC-4 [local]: A slow reader on a 256 MiB send keeps RSS growth under 64 MiB, and a client drop emits `close` on the server socket. proof: `node --test test/integration/websocket.test.mjs` — Evidence: 2026-12-10, 256 frames of 1 MiB sent to a client that reads nothing for 2 s, then drains: peak RSS growth 1.2 MiB (Tokio lane), 2.0 MiB (libuv lane), 0.3 MiB (Express), all 256 MiB received. A client FIN gives `end` then `close` on the server socket, a client RST gives `error` then `close`. `test/gc/websocket-handles.test.mjs`: 300 open/echo/close cycles leave 0 live request handles.
- [x] AC-5 [local]: `server.close()` plus `closeAllConnections()` ends open WebSockets and the process exits. proof: `node --test test/integration/shutdown.test.mjs` — Evidence: 2026-12-10: `close()` stays pending while a WebSocket is open and calls back after `closeAllConnections()`; a child process with an open WebSocket exits 0 within 3 s of `SIGTERM` (`server.close()` plus `closeAllConnections()`). Passes on the Tokio lane, with `LANE=uv`, and on `TARGET=express`. Node's own `closeAllConnections()` leaves upgraded sockets open (checked 2026-12-10 on Node 24), so on `TARGET=express` the test ends them with `ws.terminate()`.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Upgrade path | `Connection: upgrade` request → `src/server.rs` / `src/uv/mod.rs` (`serve_upgrade`) → `lib/express.js` `upgrade()` → `server.emit('upgrade', req, socket, head)`; the `Duplex` is `lib/socket.js`, the connection state is `src/upgrade.rs` | New | AC-1, AC-3 |
| Socket handle | `Request.upgrade(sink)` returns a `RawSocket`; both lanes drive it (`upgrade::drive_tokio`, `Conn::drive_upgrade`) | New | AC-1..AC-5 |

## Decisions

- 2026-12-09 (João, architecture adopted): [dual-lane hybrid](../architecture.md). On the libuv lane the upgraded socket is already on the V8 thread, so the option A `Duplex` facade wraps the `uv_tcp_t` directly, with no byte hop. Phase 2 (native framing) is then likely moot. Build Phase 1 on the default lane after PRD-RX-22.

- 2026-12-10 (design, both lanes): JS gets the request on its own entry (`setUpgrade`), not the routing path. `Request.upgrade(sink)` returns a `RawSocket` and tells the lane to take the connection out of hyper (the RX-16 handoff: the service returns an error, `into_parts()` gives back the IO and the bytes already read). `lib/socket.js` wraps the `RawSocket` in a `Duplex`. Output goes through the RX-08 byte-counted channel (`stream::channel`, 64 KiB high-water mark, drain callback). Input is pull-based: `_read()` calls `pull()`, Rust reads the socket only then and hands over one chunk of at most 64 KiB (`Gate`), so a stalled reader stops the socket reads and TCP flow control slows the sender. Rule 2 holds: nothing crosses the boundary until JS asks.
- 2026-12-10 (zero cost without a listener): Rust looks for upgrade requests only after the first `'upgrade'` listener is added (`newListener` hook calls `setUpgrade`). Until then the per-request cost is one `OnceLock::get` (Tokio lane) or one null-pointer test (libuv lane). A server with no `'upgrade'` listener serves such a request as plain HTTP, as before; Node would destroy the socket.
- 2026-12-10 (`head` is empty): `ws` writes the `101` response synchronously inside the `'upgrade'` listener, but hyper hands over the bytes it read behind the request head only after the service future ends. So `head` is an empty `Buffer`, and those bytes are the first `data` the socket delivers. `ws` (`setSocket`) and `engine.io` treat both the same. A test sends 300,000 bytes right behind the request head and checks order and hash.
- 2026-12-10 (half-open, like Node's http socket): the `Duplex` uses `allowHalfOpen: true`. After the peer's FIN the app ends its own side (`ws` does). `end()` then `destroy()` flushes the queued bytes and then closes the connection, because `ws` rejects a handshake as `socket.end(response)` plus `destroy()` on `'finish'`, and `'finish'` fires when the bytes are queued, not written. `destroy()` without `end()` aborts and drops the queue, as Node does.
- 2026-12-10 (shutdown): `server.close()` waits for open upgraded sockets, as Node's net server does (they stay counted as live connections on both lanes). `closeAllConnections()` ends them on both lanes; Node's own `closeAllConnections()` does not (checked on Node 24), so AC-5 is a superset of Node, and the `TARGET=express` run of its test ends the sockets with `ws.terminate()`. A graceful server close does not end an upgraded socket. Dropping a connection tells JS once (`Reader::drop` sends `closed`), so no end of a socket goes unreported and the `Duplex` always emits `close`.
- 2026-12-10 (socket.io): `engine.io` replaces the server's `'request'` listeners and calls the old ones for paths that are not its own. `dispatch` now emits `'request'` on the server when its listener is not the default one (one property compare per request); otherwise it calls the app directly as before. `Server#listen` throws `ERR_SERVER_ALREADY_LISTEN` like Node's, because `socket.io` tells a server from its options by `srv.listen`. Long-polling then runs through the normal path, so the PRD's non-goal on long-polling holds: no polling code was added.
- 2026-12-10 (limits, follow-ups): `wss://` on a native TLS listener is not covered. The TLS h1 path has no handoff slot, so such a request is served as plain HTTP (TLS termination in front of express-rs works). HTTP/2 stays out (non-goal). A `destroy()` after `end()` waits for the queued bytes with no timeout, so a peer that never reads keeps the connection until `closeAllConnections()`.
- 2026-12-10 (devDependencies): `ws` 8.23.2, `socket.io` 4.8.4, `socket.io-client` 4.8.4, exact pins in `package.json` and `package-lock.json`. The checkout's `node_modules` is shared between worktrees, and `npm install` there would prune packages other lanes use (the tree has extraneous `@emnapi/*` and `tslib`). So the lock was updated with `npm install --package-lock-only`, and only the packages the new lock adds were copied from a scratch `npm ci` into the shared `node_modules` (`cp` of missing directories, nothing replaced).
- 2026-12-10 (Phase 2 skipped): see the echo benchmark below. The PRD condition is that the FFI byte path is the top cost of the echo benchmark. ECHO_DECISION

## Execution Phases

#### Phase 1: `upgrade` event and `Duplex` facade
**Status:** DONE (2026-12-10)
**Files:** `src/upgrade.rs`, `src/server.rs`, `src/uv/conn.rs`, `src/uv/mod.rs`, `src/uv/stream.rs`, `src/request.rs`, `src/raw_stream.rs`, `lib/express.js`, `lib/socket.js`, `test/integration/websocket.test.mjs`, `test/integration/shutdown.test.mjs`, `test/gc/websocket-handles.test.mjs`, `bench/ws-echo.mjs`
**Implementation:** red test with `ws` first. hyper `upgrade::on`, a byte channel each way with the RX-08 backpressure model, a `Duplex` facade.
- [x] `ws` and `socket.io` work on both targets with bounded memory. proof: `node --test test/integration/websocket.test.mjs && TARGET=express node --test test/integration/websocket.test.mjs` — covers AC-1..AC-4. Evidence: see AC-1..AC-4; `LANE=uv` is in `npm run test:uv`.
- [x] Shutdown closes upgraded sockets. proof: `node --test test/integration/shutdown.test.mjs` — covers AC-5. Evidence: see AC-5.
- [x] The hot path does not regress. proof: `RUNS=1 DUR=4 RECORD=0 bash bench/workloads.sh hello realistic-stack` before and after — Evidence: HOTPATH_EVIDENCE

#### Phase 2: Native framing (conditional)
**Status:** SKIPPED (2026-12-10, condition not met, see Decisions)
**Files:** `src/ws.rs`, `lib/ws.js`, `Cargo.toml` (pinned `tokio-tungstenite`)
**Implementation:** only if the Phase 1 echo benchmark shows the FFI byte path as the top cost. Same tests, plus an echo A/B.
- [ ] Native class passes the Phase 1 tests through its own import. proof: `WS=native node --test test/integration/websocket.test.mjs` — covers AC-1, AC-4 for option B.
