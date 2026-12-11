# PRD-RX-33 — Native WebSocket Routes (`app.ws`)

**Status:** IN PROGRESS (2026-12-10)
**Priority:** P2 — the RX-18 `ws` drop-in path echoes slower than Express (0.6x to 0.7x). A native path with Rust framing and batched delivery can beat both Express and `fulmine.js` (`app.ws` on µWS).
**Complexity:** 7 (MEDIUM) — new Rust module (+2), both lanes (+2), 3 to 5 files (+1), new public API (+1), long-lived per-connection state across threads (+1).
**Owner:** Agent (lane `wsnative`)
**Depends on:** PRD-RX-18 (the raw upgraded socket drivers on both lanes), PRD-RX-23 (`AsyncQueue` single flight), PRD-RX-22.

## Context

RX-18 made `new WebSocketServer({ server })` from `ws` work through a `Duplex` facade over a raw Rust socket. Every message crosses the Rust/V8 boundary as bytes, one call per read and per write, and `ws` does the framing in JS. Measured echo (RX-18 Decisions): Express 117k msg/s at 6.7 us of CPU per message, express-rs 83k (Tokio lane) and 71k (libuv lane). `fulmine.js` cannot run `ws` at all, but it offers `app.ws(path, { open, message, close, upgrade })`, which µWS serves in C++ with one JS call per message.

This PRD adds the same shape to express-rs with the `express-ws` API, so `express-ws` apps move over by dropping the package: `app.ws(path, (ws, req) => { ws.on('message', fn); ws.send(data); ws.close() })`.

## Solution

- **Handshake and framing in Rust** (`src/ws.rs`): the `101` answer (`Sec-WebSocket-Accept` from SHA-1 through the `ring` crate that `rustls` already pulls in), a minimal RFC 6455 reader (masking, fragmentation, control frames between fragments, UTF-8 check, close codes, size limit) and the close handshake. The server frames its own output (no mask).
- **One wake per batch** (invariant 2): the `Reader` of an RX-18 upgraded connection runs the codec and pushes `(id, kind, payload)` events to one `AsyncQueue` in a process-wide `Hub`. The first event into an idle queue wakes V8 (a weak TSFN); `lib/batch.js` `drive` takes the next batch in `setImmediate`. A batch is one `Buffer` of records, so a message costs no napi object.
- **One flush per batch**: `ws.send()` appends a record to a JS buffer; the end of the batch (or a microtask, for a send from a timer) calls `wsFlush` once. Rust frames each record and queues it on the connection's byte channel (RX-08 `stream::Sender`, `queued()` is `bufferedAmount`).
- **Both lanes**: the RX-18 drivers (`upgrade::drive_tokio`, `Conn::drive_upgrade`) are unchanged except for the read credit: a WebSocket `Reader` pulls its own gate, and pauses while more than 1 MiB of events wait for JS, so a slow handler stalls the sender through TCP.
- **Routing through the Express router**: a ws route is a GET route on `<path>/.websocket` (the `express-ws` convention). The upgrade request runs through `app.handle`, so mounts, middleware, params and `next()` work as in Express. `router.ws` is added to the router prototype (`express-ws` does not patch Express 5 routers by itself).

## Non-Goals

- `permessage-deflate`, `wss://` on a native TLS listener, HTTP/2 WebSockets.
- Pub/sub (`publish`, `subscribe`) and `fulmine`'s `upgrade` hook (middleware before the route covers it).
- The `ws` drop-in path (RX-18); its throughput is another lane's work.

## Acceptance Criteria

- [ ] AC-1 [local]: `app.ws(path, (ws, req) => ...)` echoes text as text and binary as binary (0 to 200,000 bytes), `req` is the express-rs request (params, query, headers), chains with `next()`, mounts under `app.use` and `router.ws`, and refuses an unmatched path with 404. proof: `node --test test/integration/ws-native.test.mjs` on both lanes (`LANE=uv`). Evidence: pending.
- [ ] AC-2 [local]: fragmentation, ping/pong, close codes (both directions), invalid UTF-8 (1007), protocol errors (1002), oversize (1009) and a dropped client (1006) behave as on `express-ws`. proof: the same file. Evidence: pending.
- [ ] AC-3 [local]: 256 MiB sent to a reader that stalls keeps RSS growth under 64 MiB, and `bufferedAmount` shows the backlog. proof: the same file. Evidence: pending.
- [ ] AC-4 [local]: `closeAllConnections()` ends open sockets and `server.close()` completes; handlers keep the async context of `listen()`. proof: the same file. Evidence: pending.
- [ ] AC-5 [local]: the same file passes on `TARGET=express` (Express 5.3.0 + `express-ws` 5.0.2). proof: `TARGET=express node --test test/integration/ws-native.test.mjs`. Evidence: pending.
- [ ] AC-6 [bench]: echo, 50 connections, 64 B and 4 KiB: express-rs native is at or above `fulmine.js` in msg/s, at or below it in CPU per message, and at least 3x Express + `express-ws`. proof: `flock <lock> node bench/ws-native-echo.mjs`. Evidence: pending.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| `app.ws` / `router.ws` | An upgrade request on a server whose app has a ws route → `lib/express.js` `wsUpgrade` → router → `lib/ws.js` `accept` → `Request.upgradeWs` (`src/request.rs`) | New | AC-1..AC-5 |
| Native framing | Bytes read by the RX-18 lane drivers → `upgrade::Reader::data` → `ws::WsRead` → `Hub` queue → `drive` → `WebSocket` events | New; the RX-18 `Duplex` path stays for `ws`, `socket.io` | AC-1..AC-3 |

## Decisions

- 2026-12-10 (own framer, not `tungstenite`): the lead's order was a pinned crate if it fits both lanes. `tungstenite` was evaluated and does not fit, for three reasons. (1) It owns its stream: it writes pongs and the close echo itself, while here every byte for the peer goes through one shared write channel that JS fills from another thread, and a JS-initiated close would send a second Close frame. (2) Its default read and write buffers are 128 KiB per connection, against the 100k-idle-sockets goal of RX-24. (3) Its `Message` API wants a validated `Utf8Bytes` and copies each payload into a `Message`, an extra copy and validation on the hottest path. The reader is about 200 lines (`src/ws.rs`), has 9 unit tests, and the SHA-1 comes from `ring`, already in the tree through `rustls` (exact pin `=0.17.14`, same as `Cargo.lock`). No new crate compiles.
- 2026-12-10 (router matching in JS, not the Rust router): the ws route is a GET route in the Express router on `<path>/.websocket`, as `express-ws` does. Mounts, `next()` chains, params and auth middleware then behave as in Express, and a refusal before the handshake (a 401 from middleware) is a real HTTP status. The cost is one JS dispatch per connection, not per message, so the hot path is unaffected. A Rust `matchit` table would need a second matcher with the same semantics on both lanes.
- 2026-12-10 (message types, `express-ws` parity): `express-ws` runs on `ws@7`, where a text message is a `string` and a binary one a `Buffer`, and `close` gets `(code, reason string)`. express-rs does the same, and passes `isBinary` as a second argument (the `ws@8` shape). `ws.send(string)` is a text frame, `ws.send(Buffer)` a binary frame; `{ binary }` overrides.
- 2026-12-10 (no `error` event for peer mistakes): `ws` emits `error` and throws when nobody listens. Here a protocol error closes the connection with the right code and `close` fires with it; an unhandled `error` crash from remote input is not worth the parity.
- 2026-12-10 (limits): a message is at most 16 MiB (`ws::MAX_MESSAGE`, close 1009). A peer more than 64 MiB behind (`ws::MAX_BUFFERED`) is reset. Input stops being read while 1 MiB of events wait for JS. A close handshake that the peer never answers ends after 30 s, as `ws` does.
- 2026-12-10 (handshake): the first offered `Sec-WebSocket-Protocol` is selected (as `ws` without `handleProtocols`); no extension is negotiated. `Sec-WebSocket-Version` must be 13 and the key 24 base64 characters, else `EBADHANDSHAKE` and a 400.
- 2026-12-10 (event buffers): messages reach JS as `subarray` views of the batch buffer, with no copy. A retained message keeps its whole batch alive (at most the 1 MiB input cap plus one message).
- 2026-12-10 (devDependency): `express-ws` 5.0.2 (exact pin). Same install method as RX-18: `--package-lock-only`, then the package directory (plus its nested `ws@7.5.15`) copied from a scratch install into the shared `node_modules`; no `npm install` in the checkout.
- 2026-12-10 (Go row skipped): `bench/go-workloads/go.mod` has no WebSocket dependency, and the lane brief forbids adding one.

## Execution Phases

#### Phase 1: Rust codec, hub, JS API, tests
**Status:** IN PROGRESS
**Files:** `src/ws.rs`, `src/upgrade.rs`, `src/request.rs`, `src/stream.rs`, `src/lib.rs`, `Cargo.toml`, `lib/ws.js`, `lib/express.js`, `test/integration/ws-native.test.mjs`, `package.json`
- [ ] AC-1..AC-5 green on both lanes and on Express.

#### Phase 2: benchmark and tuning
**Status:** PENDING
**Files:** `bench/ws-native-echo.mjs`
- [ ] AC-6.
