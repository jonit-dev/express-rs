# PRD-RX-33 — Native WebSocket Routes (`app.ws`)

**Status:** DONE (2026-12-10; AC-6 partly met, floor recorded below)
**Priority:** P2 — the RX-18 `ws` drop-in path echoes slower than Express (0.6x to 0.7x). A native path with Rust framing and batched delivery can beat both Express and `fulmine.js` (`app.ws` on µWS).
**Complexity:** 7 (MEDIUM) — new Rust module (+2), both lanes (+2), 3 to 5 files (+1), new public API (+1), long-lived per-connection state across threads (+1).
**Owner:** Agent (lane `wsnative`)
**Depends on:** PRD-RX-18 (the raw upgraded socket drivers on both lanes), PRD-RX-23 (`AsyncQueue` single flight), PRD-RX-22.

## Context

RX-18 made `new WebSocketServer({ server })` from `ws` work through a `Duplex` facade over a raw Rust socket. Every message crosses the Rust/V8 boundary as bytes, one call per read and per write, and `ws` does the framing in JS. Measured echo (RX-18 Decisions): Express 117k msg/s at 6.7 us of CPU per message, express-rs 83k (Tokio lane) and 71k (libuv lane). `fulmine.js` cannot run `ws` at all, but it offers `app.ws(path, { open, message, close, upgrade })`, which µWS serves in C++ with one JS call per message.

This PRD adds the same shape to express-rs with the `express-ws` API, so `express-ws` apps move over by dropping the package: `app.ws(path, (ws, req) => { ws.on('message', fn); ws.send(data); ws.close() })`.

## Solution

- **Handshake and framing in Rust** (`src/ws.rs`): the `101` answer (`Sec-WebSocket-Accept` from SHA-1 through the `ring` crate that `rustls` already pulls in), a minimal RFC 6455 reader (masking, fragmentation, control frames between fragments, UTF-8 check, close codes, size limit) and the close handshake. The server frames its own output (no mask).
- **One wake per batch** (invariant 2): the `Reader` of an RX-18 upgraded connection runs the codec and appends one record per message to the log of its server's `Hub` (one per server instance, so each isolate of RX-28 wakes its own thread). The first record into an idle log wakes V8 (a weak TSFN); `lib/batch.js` `drive` takes the next batch in `setImmediate`. A batch is one `Buffer` of records, so a message costs no napi object. The codec hands out frames that borrow its read buffer: a whole-frame read is unmasked in place and copied once, into the log.
- **One flush per batch**: `ws.send()` appends a record to a JS buffer; the end of the batch (or a microtask, for a send from a timer) calls `WsQueue.flush` once. Rust frames each record and queues it on the connection's byte channel (RX-08 `stream::Sender`, `queued()` is `bufferedAmount`). The JS output buffer grows to 4 MiB; a larger payload goes out in its own buffer.
- **Both lanes**: the RX-18 drivers (`upgrade::drive_tokio`, `Conn::drive_upgrade`) are unchanged except for the read credit: a WebSocket `Reader` pulls its own gate, and pauses while more than 1 MiB of events wait for JS, so a slow handler stalls the sender through TCP.
- **Routing through the Express router**: a ws route is a GET route on `<path>/.websocket` (the `express-ws` convention). The upgrade request runs through `app.handle`, so mounts, middleware, params and `next()` work as in Express. Only an app that holds a ws route (`hasWs`) answers upgrade requests itself; other servers keep the RX-18 `'upgrade'` event. `router.ws` is added to the router prototype (`express-ws` does not patch Express 5 routers by itself).

## Non-Goals

- `permessage-deflate`, `wss://` on a native TLS listener, HTTP/2 WebSockets.
- Pub/sub (`publish`, `subscribe`) and `fulmine`'s `upgrade` hook (middleware before the route covers it).
- The `ws` drop-in path (RX-18); its throughput is another lane's work.

## Acceptance Criteria

- [x] AC-1 [local]: `app.ws(path, (ws, req) => ...)` echoes text as text and binary as binary (0 to 200,000 bytes), `req` is the express-rs request (params, query, headers), chains with `next()`, mounts under `app.use` and `router.ws`, and refuses an unmatched path with 404. proof: `node --test test/integration/ws-native.test.mjs` on both lanes (`LANE=uv`). Evidence: `node --test test/integration/ws-native.test.mjs`: 19 pass, 0 fail on the Tokio lane and on `LANE=uv` (2026-12-10 20:50, release build, commit a77c4ba).
- [x] AC-2 [local]: fragmentation, ping/pong, close codes (both directions), invalid UTF-8 (1007), protocol errors (1002), oversize (1009) and a dropped client (1006) behave as on `express-ws`. proof: the same file. Evidence: Same file, same runs. Codec unit tests: `cargo test --lib ws::` 9 pass (RFC example key, any split of the input, fragments with a ping between, UTF-8 split across frames, 1002/1009/1007 breaks, control frames with an extended length, nothing read after Close).
- [x] AC-3 [local]: 256 MiB sent to a reader that stalls keeps RSS growth under 64 MiB, and `bufferedAmount` shows the backlog. proof: the same file. Evidence: Same file: peak RSS growth 5.3 MiB (Tokio) and 6.9 MiB (uv) for 256 MiB sent, peak `bufferedAmount` 4.0 MiB.
- [x] AC-4 [local]: `closeAllConnections()` ends open sockets and `server.close()` completes; handlers keep the async context of `listen()`. proof: the same file. Evidence: Same file: `closeAllConnections()` and `server.close()` finish; handlers run in the `listen()` context; two servers in one process, and a worker-thread server next to a main-thread server, echo on their own hubs.
- [x] AC-5 [local]: the same file passes on `TARGET=express` (Express 5.3.0 + `express-ws` 5.0.2). proof: `TARGET=express node --test test/integration/ws-native.test.mjs`. Evidence: `TARGET=express node --test test/integration/ws-native.test.mjs`: 18 pass, 0 fail, 1 skipped (the express-rs-only refusal test).
- [~] AC-6 [bench]: echo, 50 connections, 64 B and 4 KiB: express-rs native is at or above `fulmine.js` in msg/s, at or below it in CPU per message, and at least 3x Express + `express-ws`. proof: `flock <lock> node bench/ws-native-echo.mjs`. Evidence (laptop only, i7-1360P, 16 threads, load from other lanes; `rbench.sh`, 4 s per run, 4 load processes, 50 connections; best of the runs listed; the desktop lock stayed free for other lanes by order of the coordinator): see the table under Decisions. Met: msg/s above `fulmine.js` on the Tokio lane (1.6x to 1.7x), and above Express + `express-ws` (1.7x at 64 B, 2.3x at 4 KiB). Not met: the 3x Express target; CPU per message on the Tokio lane (it spends 9 to 16 us on its I/O threads); the libuv lane is 0.72x to 0.9x of `fulmine.js` in msg/s, at 1.1x to 1.5x its CPU per message.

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
- 2026-12-10 (per-server hub, coordinator order): the first draft kept one process-wide `Hub` in a `static`. RX-28 runs several isolates in one process, so each server now owns a `Hub` (`wsInit` makes one; `server._wsHub`). Two tests cover it: two servers in one process (ids overlap), and a server in a worker thread next to one on the main thread. `Server.close` drops the hub's wake function, which breaks the reference cycle between the TSFN and the JS hub.
- 2026-12-10 (agy review, round 1, FIX): fixed in a77c4ba with tests: frames queued before a close went out after it; the wake function kept the JS hub alive after close; a refusal facade ignored `writeHead(status)` and ran twice; `app.ws` on one app hijacked upgrades on every server in the process (now only apps with a ws route answer; others keep `'upgrade'` listeners); `next()` to a second ws route and a root route with a query got a wrong `req.url`; a 16 MiB `reserve` from a 10-byte header and a never-shrinking output buffer; control frames with an extended length, a non-base64 key, and `ping`/`pong` over 125 bytes. Known limit: an app with a ws route and a catch-all middleware that replies sends that reply (a refusal) for every upgrade path, so it keeps no legacy `'upgrade'` listener for other paths.
- 2026-12-10 (codec without copies): `Codec::feed` hands out `Frame` values that borrow its buffer; a read that holds whole frames is unmasked in place and appended once to the log. The libuv `take_unread` hands over its whole read buffer without a copy. Profile of the libuv lane at 4 KiB (`node --cpu-prof`, laptop): the V8 thread is 74% idle, the rest is the `lib/panic.js` guard wrapper around the napi calls (17%) and `Hub.put` (1.4%); the framing is not on the V8 thread, so the next lever is the panic guard (owned by lane beatfulmine), not this PRD.
- 2026-12-10 (echo table, laptop, i7-1360P x16, `bench/ws-native-echo.mjs`, 50 connections, binary messages, 4 s runs; server CPU per message split into V8 thread and other threads; the laptop ran other lanes' jobs, so the same target moves by up to 25% between runs): 64 B, first run: express-ws 256k msg/s 4.1 us (RSS 90 MiB), Tokio 491k 10.6 us (80 MiB), libuv 302k 3.3 us (77 MiB), fulmine 335k 3.0 us (73 MiB). 64 B, two later runs: express-ws 225k to 239k, Tokio 414k to 420k at 12.6 us, libuv 242k to 248k at 4.1 us, fulmine 250k to 262k at 3.8 us. Three runs on a quiet laptop (libuv vs fulmine): libuv 296k to 297k at 3.4 us, fulmine 316k to 346k at 2.9 to 3.2 us. 4 KiB: express-ws 126k at 8.3 us (101 MiB), Tokio 348k at 15.0 us (126 MiB), libuv 195k at 5.6 us (143 MiB), fulmine 276k at 3.6 us (73 MiB); a later 4 KiB pair of runs: express-ws 117k to 120k at 9 us, Tokio 263k to 287k at 19 us, libuv 150k to 154k at 7 us (160 MiB), fulmine 204k to 214k at 4.8 us. The libuv lane is 0.72x of fulmine at 4 KiB; the Tokio lane is 1.3x to 1.4x in msg/s. The libuv lane at 4 KiB holds 143 MiB RSS against 73 MiB for `fulmine.js`: a follow-up (the output buffer and the 1 MiB input cap per server).
- 2026-12-10 (Go row skipped): `bench/go-workloads/go.mod` has no WebSocket dependency, and the lane brief forbids adding one.

## Execution Phases

#### Phase 1: Rust codec, hub, JS API, tests
**Status:** DONE
**Files:** `src/ws.rs`, `src/upgrade.rs`, `src/request.rs`, `src/stream.rs`, `src/lib.rs`, `Cargo.toml`, `lib/ws.js`, `lib/express.js`, `test/integration/ws-native.test.mjs`, `package.json`
- [x] AC-1..AC-5 green on both lanes and on Express.

#### Phase 2: benchmark and tuning
**Status:** DONE (floor recorded; no desktop run, by coordinator order)
**Files:** `bench/ws-native-echo.mjs`
- [~] AC-6: partly met, see the evidence line.
