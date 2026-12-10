# PRD-RX-22 — libuv Lane: Behavior Parity and Cutover

**Status:** DONE 2026-12-10 (branch rx22-parity). AC-1..AC-6 hold. AC-6 shipped as the core-count rule of D13, not a blanket default (see Decisions). Open: the uv lane is 2-3% slower on hello than its RX-21 form (see Decisions, last entry).
**Priority:** P1 — the RX-21 speed reaches users only when the libuv lane is the plain-HTTP default (AC-6). Until every behavior the Tokio lane proved also holds here, it stays off.
**Complexity:** 6 (MEDIUM) — 6–10 files (+2), connection lifecycle state on the V8 thread (+2), behavior parity across two lanes (+2 judged); risk override: none.
**Owner:** Agent
**Depends on:** PRD-RX-21 (core lane), PRD-RX-23 (Tier 2 offload, so native middleware works on the lane), PRD-RX-09 (shutdown semantics to match).

## Context

Architecture: [architecture.md](../architecture.md), Layer 2. The Tokio lane passed these behaviors through RX-07 (disconnect), RX-08 (streaming, backpressure, SSE), RX-09 (shutdown, timeouts) and RX-11 (panic isolation, trust proxy). The libuv lane must pass the same tests before it becomes the default for plain HTTP/1.1. On libuv some of this is simpler: a read of EOF is a disconnect, and the write queue size (`uv_stream_get_write_queue_size`) is the backpressure signal.

## Solution

- **Disconnect:** EOF or a read error on the `uv_tcp_t` emits `close` on the open `res` and sets `req.aborted` (RX-07 event order).
- **Streaming and backpressure:** `res.write()` returns `false` above the write queue high-water mark. `drain` fires when the queue empties. `req` pauses with `uv_read_stop` and resumes with `uv_read_start`.
- **Shutdown and timeouts:** `server.close()` stops the listener, drains, then emits `close`. `closeAllConnections()` closes every handle. `keepAliveTimeout`, `headersTimeout` and `requestTimeout` run on `uv_timer_t` through the hyper `Timer`.
- **Cutover:** ~~plain HTTP/1.1 listeners use the libuv lane by default. TLS and HTTP/2 stay on Tokio. Delete the RX-21 test-only switch. The integration suite keeps running on both lanes, because TLS connections still use the Tokio lane.~~ Changed by D13 (lead, AFK): plain HTTP/1.1 listeners use the libuv lane only when `os.availableParallelism() <= 1` (the measured crossover) and the app mounts no native static or compression layer. Above that, and for TLS and HTTP/2, the Tokio lane serves. The RX-21 switch stays as an internal test override (`Symbol.for('express-rs.lane')`), never a user option, no environment variable. The integration suite runs on both lanes.

## Non-Goals

- New behavior. Every AC here is a test that already passes on the Tokio lane.

## Acceptance Criteria

- [x] AC-1 [local]: Disconnect tests pass on the libuv lane. proof: `LANE=uv node --test test/integration/disconnect.test.mjs test/integration/disconnect-edges.test.mjs` — Evidence: `ℹ tests 8 ℹ pass 8 ℹ fail 0 ℹ skipped 0`.
- [x] AC-2 [local]: Streaming, backpressure and SSE tests pass on the libuv lane, with the same RSS bounds. proof: `LANE=uv node --test test/integration/streaming.test.mjs test/integration/backpressure.test.mjs` — Evidence: with streaming-edges, `ℹ tests 15 ℹ pass 15 ℹ fail 0 ℹ skipped 0` (the RSS bounds are asserted by the same tests as on the Tokio lane).
- [x] AC-3 [local]: Shutdown and timeout tests pass on the libuv lane. proof: `LANE=uv node --test test/integration/shutdown.test.mjs test/integration/timeouts.test.mjs` — Evidence: `ℹ tests 11 ℹ pass 11 ℹ fail 0 ℹ skipped 0` (includes the new `closeIdleConnections()` test and the slow-second-request keepAliveTimeout test, which also passes on the Tokio lane and on `TARGET=express`).
- [x] AC-4 [local]: Panic, hardening and trust-proxy tests pass on the libuv lane. proof: `LANE=uv node --test test/integration/panic.test.mjs test/integration/hardening.test.mjs` — Evidence: hardening + trust-proxy `ℹ tests 12 ℹ pass 12 ℹ fail 0`; panic needs the test-hooks build: with `npx napi build --platform --features test-hooks`, `LANE=uv` panic.test.mjs 4/4 and uv-panic.test.mjs 3/3 (release build restored afterwards).
- [x] AC-5 [local]: The vendored Express suite passes 1259/1261 on the libuv lane. proof: `LANE=uv node scripts/compat-report.mjs` — Evidence: `LANE=uv` from a copy outside dot-directories: `express-rs: 1259/1261 passed (99.8%), 0 pending, 0 files skipped`; default lane the same 1259/1261. The 2 failures are `test/req.ip.js` on both lanes (pre-existing)..
- [x] AC-6 [local]: ~~After cutover, a plain `app.listen(port)` serves on the libuv lane with no option, and the test-only switch is gone from the code. proof: `node --test test/integration/lane.test.mjs && ! grep -rn 'laneSwitch' lib src`~~ Changed by D13 (lead, AFK): a plain `app.listen(port)` serves on the libuv lane only when `os.availableParallelism() <= CROSSOVER` (1, from the table below) and the app has no native static or compression layer; otherwise on the Tokio lane. The switch is an internal test override only. At 1 core every row is at least 1.0x express. proof: `node --test test/integration/lane.test.mjs` and the two tables below — Evidence: lane.test.mjs `ℹ tests 5 ℹ pass 5 ℹ fail 0` (red check: with `pickLane` forced to `'tokio'`, 2 of 5 fail); 1-core table below.
- [x] AC-7 [local]: The RX-23 uv skips that waited on streamed replies are removed. proof: `LANE=uv node --test test/native/` — Evidence: composition 7/7, order 2/2, static 2/2, async-context 6/6 on the libuv lane. Two batching tests in `test/native/batch.test.mjs` stay skipped on the libuv lane by design (they count Tokio-lane JS entries).

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Plain-HTTP lane rule | `app.listen(port)` → `lib/lane.js` `pickLane` (libuv lane at 1 core, no native static/compression; else Tokio) | Replaces the RX-21 `kUvLane` switch; Tokio keeps everything else | AC-6 |

## Crossover measurement (D13)

Method: `bench/ab.sh` on one release build (`.node` 3.1 MB), both lanes from the same snapshot, 7 rounds x 4 s, `oha -c 100` on cpus 16-23, server pinned with `taskset` to cpus 0..N-1, order rotated per round, paired same-round ratio, load 5-15/24. Median req/s, tokio vs uv, then uv / tokio (paired).

| cores | hello | json-post | api | static |
|---|---|---|---|---|
| 1 | 27,119 vs 27,547 (1.026x) | 17,223 vs 20,428 (1.204x) | 11,715 vs 9,571 (0.806x) | 11,168 vs 9,588 (0.852x) |
| 2 | 36,440 vs 27,620 (0.758x) | 23,199 vs 19,898 (0.860x) | 17,164 vs 12,691 (0.750x) | 14,112 vs 12,996 (0.921x) |
| 3 | 53,654 vs 28,324 (0.528x) | 28,100 vs 19,830 (0.706x) | 23,655 vs 18,373 (0.777x) | 29,802 vs 26,648 (0.966x) |
| 4 | 56,366 vs 28,638 (0.447x) | 32,427 vs 19,694 (0.608x) | 26,094 vs 18,872 (0.718x) | 36,152 vs 34,691 (0.921x) |

How `CROSSOVER = 1` was chosen: the uv lane beats Tokio on the owner's hard-gate rows (hello, json-post) at 1 core only. At 2 cores and up it loses on every row. At 1 core it loses on api (0.81x) and static (0.85x): those rows send every request through the Tokio pool and back (RX-23), so the libuv lane pays a hop that it was meant to remove. So the rule has two parts: cores <= 1, and the app mounts no native static or compression layer (`native.offloads(app)`). An app with those layers stays on Tokio at any core count. An earlier run of the same script (before the hot-path work below) read uv api 1.009x and static 0.936x at 1 core, and a first 7-round run of this table read api 0.95x; the api row is noisy (+-5%) and the decision does not depend on it, since static is below 1.0x in both runs.

### 1 core after the rule, against real Express (owner hard gate)

`bench/ab.sh` with `TARGET=express` as a third variant, 11 rounds x 4 s, server on cpu 0. The lane column is what `app.listen` picks under the rule.

| row | express | Tokio lane | uv lane | lane picked | picked / express |
|---|---|---|---|---|---|
| hello | 24,958 | 26,729 (1.071x) | 28,622 (1.163x) | uv | 1.163x |
| json-post | 16,588 | 17,535 (1.059x) | 20,356 (1.225x) | uv | 1.225x |
| api | 5,040 | 11,884 (2.372x) | 9,928 (1.918x) | Tokio (offloads) | 2.372x |
| static | 2,813 | 11,396 (4.455x) | 9,801 (3.623x) | Tokio (offloads) | 4.455x |

Every row is at least 1.0x Express at 1 core, and no row is below the Tokio lane that served it before this PRD.

## Decisions

- 2026-12-10 (agent, D13 from the lead): the cutover is the core-count rule above, not a blanket default. `lib/lane.js` `pickLane(app, offloads)`: libuv lane when `os.availableParallelism() <= CROSSOVER` and no native static/compression layer; Tokio otherwise. The test override `Symbol.for('express-rs.lane')` takes `'uv'`, `'tokio'`, or a core count (so `lane.test.mjs` proves both sides of the threshold on any machine); `test/integration/_target.mjs` forces the lane under test (Tokio by default, uv with `LANE=uv`), so the suites do not depend on the core count of the host. No environment variable, no user option. Windows builds have no `UvServer` and always pick Tokio.
- 2026-12-10 (agent): **TLS and HTTP/2 always Tokio** holds trivially: `lib/` has no TLS or h2 listener yet (RX-12), so `listen()` only builds plain HTTP/1.1 servers. When RX-12 adds them they must not go through `pickLane`.
- 2026-12-10 (agent): **Disconnect.** When the hyper connection future ends (EOF, reset, `destroy()`), `Conn::drive` drops it at once, which drops the in-flight service future and its `AbortGuard`: the abort and `close` events fire in the RX-07 order, at the moment the client left, not at `uv_close`. The guard, `AbortSlot` and `Active` are the Tokio lane's own types.
- 2026-12-10 (agent): **Streamed replies reuse the Tokio lane's `stream::channel`/`ChanBody` and `stream_response`** (now `pub(crate)`). Backpressure is the existing chain: JS `write()` waits on the channel, the channel waits on hyper polling the body, hyper waits on `UvStream` write (`HIGH_WATER` 64 KiB, `uv_try_write` then queued writes). `drain` comes back through the TSFN as on Tokio.
- 2026-12-10 (agent): **Request bodies.** `take_body` reads the frames that already arrived (below 64 KiB) and hands them to JS whole (no hop for a small POST). Otherwise it passes the frames read so far as a `prefix` plus the rest of the body to `Upload` (a Tokio task, since `Upload` is shared with the Tokio lane). A body already complete costs nothing. While a body has not arrived, `Idle` tells `Conn::drive` that only I/O can move the connection, so the wait ends and the handler starts before the body ends, as in Node. The 1 MiB `MAX_BODY` cap and the 501 answer are gone.
- 2026-12-10 (agent): **Timers.** One shared, unref'd `uv_timer_t` per server, armed at the earliest deadline (`Server::arm` only moves it earlier, `rearm` recomputes after a tick or a `set_timeout_ms`). `Conn::arm_timer` arms the keep-alive deadline once per connection. `on_timer` expires headers (close) and keep-alive (graceful shutdown) with the same `ConnState` rules as the Tokio watchdog (RX-09). `requestTimeout` of a streamed body runs in `Upload` on Tokio and ends a uv connection through `ConnState::kill` -> `ConnWake::kill` -> `WakeQueue`, so no libuv call runs on a Tokio thread. A hyper `Timer` was not used: hyper 1's http1 timers only cover header read, and the RX-09 rules need the keep-alive and request deadlines too.
- 2026-12-10 (agent): **`server.close()` waits one `setImmediate` before emitting `close`** (`lib/express.js`, both lanes). The drain callback ran in the same loop turn that wrote the last response, so an in-process client could still be reading it (hardening 5c: "close cb 1 ms before request finished"). Node's `http.Server` closes after the poll phase too.
- 2026-12-10 (agent): **RX-21 ponytails.** The 16 KiB write cap: not changed. hyper's `max_buf_size(16 KiB)` is the same setting as the Tokio lane, and the streaming tests with large downloads pass on both; a throughput change would need its own A/B. "Failed connection closes silently": kept silent on purpose (Node does not log client resets either); comment reworded. The RST case (reply without reading an 8 MiB upload): `uv_close` without `uv_shutdown` could cut the reply; the test passes 15 of 15 runs on both lanes.
- 2026-12-10 (agent): **Difference kept.** A request whose body is tiny and already buffered is not aborted early if the client leaves before JS replies (no `Upload` exists to notice); the abort still fires through the dropped connection future. Same as the Tokio lane for buffered bodies.
- 2026-12-10 (agent, gates on the final build): `npm run check` exit 0 (cargo fmt, clippy host and `x86_64-pc-windows-msvc`, `cargo test --lib` 6 passed, biome, debug build, `npm test`); compat 1259/1261 on both lanes from a copy outside dot-directories; `scripts/uv-abi-smoke.sh`: glibc Node 22.22.0, 24.22.1, 26.13.1 and musl Node 22.24.0, 24.24.0 all served 200 on the uv lane; panic tests with a test-hooks build: 7/7 on both lanes.
- 2026-12-10 (agent, hot path): the first Phase 1 build measured 0.93-0.95x the RX-21 uv lane on hello (paired, 1 core). Per request it cost a boxed 2.3 KB future (above glibc's 1032-byte tcache limit), a clock read plus a locked add in several places, and a wake for the idle watchdog that only the Tokio lane needs. Fixes: the request head and the rare paths (`offload_static`, `take_body`, `compress_reply`) are boxed so the per-request future is 728 bytes; `ConnState::polled()` makes the libuv lane skip the idle `Notify`, the clock read in `Active::drop` and the locked ops (one thread owns a polled connection); `Rc<Cx>` replaces three clones per request; `ChanBody` is boxed in `ResBody` (264 -> 96 byte response). Residual: hello on the uv lane reads 0.97x the RX-21 uv lane (28,569 vs 29,346, 15 rounds, pinned 1 core; a build with one extra no-op napi function reads 1.006x), api reads 0.95x paired but 9,857 vs 9,786 on medians (inside the +-5% spread), json-post 1.000x, static 1.016x, Tokio lane 1.000x hello and 0.994x api. `perf stat` shows equal instructions and cycles per request, so the remaining 2-3% on hello is not explained: it stays open (owner gate: nothing slower). It does not make hello slower for users, who go from the Tokio lane (26,729 at 1 core) to the uv lane (28,622) under the rule.

## Execution Phases

#### Phase 1: Lifecycle parity
**Status:** DONE 2026-12-10 (commit `86632b1`, perf follow-up with the Phase 2 commit)
**Files:** `src/uv/conn.rs`, `src/uv/stream.rs`, `src/uv/mod.rs`, `src/conn.rs`, `src/upload.rs`, `src/server.rs`, `src/request.rs`
**Implementation:** the whole integration suite ran with `LANE=uv`; fixed in this order: disconnect, streaming, shutdown, timeouts, panic.
- [x] Integration suite green on the libuv lane. proof: `LANE=uv node --test 'test/integration/*.test.mjs' 'test/native/*.test.mjs'` — Evidence: `ℹ tests 157 ℹ pass 148 ℹ fail 0 ℹ skipped 9` (2 batching tests that count Tokio JS entries, 7 that need the test-hooks build). The default lane: `ℹ tests 157 ℹ pass 150 ℹ fail 0 ℹ skipped 7`.

#### Phase 2: Compat and cutover
**Status:** DONE 2026-12-10
**Files:** `lib/lane.js`, `lib/native.js`, `lib/express.js`, `scripts/compat-report.mjs`, `test/integration/lane.test.mjs`
- [x] Compat holds on the lane and the lane rule is in place. proof: `LANE=uv node scripts/compat-report.mjs && node --test test/integration/lane.test.mjs` — covers AC-5, AC-6.
- 2026-12-10 (agent, review fix): the reviewer found a leaked idle socket. `Conn::arm_timer` latched a per-connection `idle_armed` flag, but `Server::rearm` stops the shared timer when every connection has a request in flight. After a keep-alive request that outlived `keepAliveTimeout`, the connection went idle with no timer and `keepAliveTimeout` never fired (Tokio lane: closed 302 ms after reply 2; uv lane: open 4 s later). Fix: the latch is gone; `arm_timer` calls `Server::arm` at every idle turn (it only moves the timer earlier, and restarts a stopped one). `Server::add` now always arms the new connection's head deadline, so a long `keepAliveTimeout` cannot delay the slow-loris cutoff. Regression test `keepAliveTimeout still closes a connection whose later request outlived the timeout` in `test/integration/timeouts.test.mjs` (red before the fix on the uv lane with `Infinity`, green after on both lanes and under `taskset -c 0`). Reviewer note: in a 1-core run uv beat the Tokio lane on hello 1.08x (28,260 vs 26,210), so the lane rule stands.
