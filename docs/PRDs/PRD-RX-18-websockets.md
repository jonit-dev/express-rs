# PRD-RX-18 — WebSockets on the Same Port

**Status:** NOT STARTED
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

- [ ] AC-1 [local]: `new WebSocketServer({ server })` from `ws` on an express-rs server completes the handshake on the HTTP port and echoes text and binary frames. proof: `node --test test/integration/websocket.test.mjs` — Evidence: pending.
- [ ] AC-2 [local]: The same test passes on `TARGET=express`. proof: `TARGET=express node --test test/integration/websocket.test.mjs` — Evidence: pending.
- [ ] AC-3 [local]: A `socket.io` server attached to the express-rs server connects a `socket.io-client` over the WebSocket transport and round-trips an event. proof: `node --test test/integration/websocket.test.mjs` — Evidence: pending.
- [ ] AC-4 [local]: A slow reader on a 256 MiB send keeps RSS growth under 64 MiB, and a client drop emits `close` on the server socket. proof: `node --test test/integration/websocket.test.mjs` — Evidence: pending.
- [ ] AC-5 [local]: `server.close()` plus `closeAllConnections()` ends open WebSockets and the process exits. proof: `node --test test/integration/shutdown.test.mjs` — Evidence: pending.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Upgrade path | `Upgrade: websocket` request → `src/server.rs` hyper upgrade → `server.emit('upgrade', req, socket, head)` in `lib/express.js` | New | AC-1, AC-3 |

## Decisions

- 2026-12-09 (João, architecture adopted): [dual-lane hybrid](../architecture.md). On the libuv lane the upgraded socket is already on the V8 thread, so the option A `Duplex` facade wraps the `uv_tcp_t` directly, with no byte hop. Phase 2 (native framing) is then likely moot. Build Phase 1 on the default lane after PRD-RX-22.

## Execution Phases

#### Phase 1: `upgrade` event and `Duplex` facade
**Status:** NOT STARTED
**Files:** `src/server.rs`, `lib/express.js`, `lib/socket.js`, `test/integration/websocket.test.mjs`
**Implementation:** red test with `ws` first. hyper `upgrade::on`, a byte channel each way with the RX-08 backpressure model, a `Duplex` facade.
- [ ] `ws` and `socket.io` work on both targets with bounded memory. proof: `node --test test/integration/websocket.test.mjs && TARGET=express node --test test/integration/websocket.test.mjs` — covers AC-1..AC-4.
- [ ] Shutdown closes upgraded sockets. proof: `node --test test/integration/shutdown.test.mjs` — covers AC-5.

#### Phase 2: Native framing (conditional)
**Status:** NOT STARTED
**Files:** `src/ws.rs`, `lib/ws.js`, `Cargo.toml` (pinned `tokio-tungstenite`)
**Implementation:** only if the Phase 1 echo benchmark shows the FFI byte path as the top cost. Same tests, plus an echo A/B.
- [ ] Native class passes the Phase 1 tests through its own import. proof: `WS=native node --test test/integration/websocket.test.mjs` — covers AC-1, AC-4 for option B.
