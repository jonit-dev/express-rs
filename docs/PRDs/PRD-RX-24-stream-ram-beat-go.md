# PRD-RX-24 — 100k Idle Streams in Less RAM than Go

**Status:** IN PROGRESS (Phase 1 harness ready; 100k baseline pending)
**Priority:** P2 — the one row where express-rs can plausibly beat Go `net/http` (AC-3, AC-4). It backs the AI-streaming pitch: LLM token streams are many idle connections, so RAM per connection decides the box size. No user is blocked today.
**Complexity:** 5 (MEDIUM) — 1–5 files (+1), per-connection state across Rust and V8 at 100k scale (+2), Go baseline across a build boundary (+1 judged), OS limits for 100k sockets (+1 judged); risk override: none.
**Owner:** Agent
**Depends on:** PRD-RX-16 (per-suspect memory table on the Tokio lane, Phase 1), PRD-RX-22 (libuv lane is the default for plain HTTP). AC-4 waits for PRD-RX-18 (WebSockets).

## Context

Today's per-stream cost (RX-08 AC-6, 10k idle SSE streams, 60 s, Ryzen 9 5900X): express-rs about 29 KiB of RSS per stream, `express@5.3.0` on Node about 18 KiB. The JS heap of express-rs is half of Node's, so the extra cost is on the Rust side. RX-08 lists four suspects: hyper connection buffers, a per-stream channel, a per-stream abort TSFN, and allocator arenas across 24 Tokio workers. On the libuv lane (RX-21/RX-22) an idle stream holds a `uv_tcp_t` and a hyper connection, with no per-stream channel and no abort TSFN.

Go `net/http` holds one goroutine stack, a `bufio.Reader` and a `bufio.Writer` per connection. Estimate (not measured): 12–20 KB per idle SSE stream. Go's base process (~10 MB) is smaller than one V8 isolate (~40 MB), so the win can only come from the per-stream slope at high counts:

```mermaid
---
config:
  themeVariables:
    xyChart:
      plotColorPalette: "#d9480f, #1971c2"
---
xychart-beta
  title "Estimated RSS vs idle streams (MiB), to be replaced by AC-1/AC-3"
  x-axis "streams (thousands)" [0, 25, 50, 75, 100]
  y-axis "RSS (MiB)" 0 --> 2200
  line "Go net/http @ ~18 KiB" [10, 450, 890, 1330, 1770]
  line "express-rs target @ ~7 KiB" [45, 216, 387, 558, 729]
```

The 100k-stream test needs care on one machine: one source/destination IP pair gives about 28k client ports (`ip_local_port_range` 32768–60999), so the client spreads over 4 loopback source addresses (127.0.0.2–127.0.0.5). `ulimit -n` is 1,048,576 here.

## Solution

1. **Extend `bench/sse-hold.mjs`** (reuse it; no new harness):
   - Targets: `express-rs`, `express`, `fulmine`, `go`. The Go server is `bench/go-sse/main.go`, idiomatic `net/http`: set headers, write `: open`, `Flush()`, then block on `r.Context().Done()`, with a 15 s heartbeat from a per-handler `time.Ticker`. The JS apps keep each `res` in a `Set` and send the heartbeat from one shared `setInterval`, which is the usual Node shape.
   - Heartbeat every 15 s on all targets (SSE keep-alive comment, as real AI streams send), so no target can park a fully idle socket.
   - The client runs in its own process and spreads connections over 4 source addresses. The server's RSS comes from `/proc/<pid>/status` (`VmRSS`), read after 60 s of holding. Record base RSS, RSS at N and `(RSS_N − RSS_base) / N`. Also record CPU: server CPU seconds over the hold (`utime + stime` from `/proc/<pid>/stat`) and the p99 lag of heartbeat delivery, so a RAM cut that costs CPU shows up.
   - Pin the Go version in `bench/go-sse/go.mod`. Default `GOGC`, no `GOMEMLIMIT`, as most Go services run.
2. **Cut per-stream memory on the libuv lane**, starting from the RX-16 suspect table: hyper read buffer size for idle HTTP/1.1 connections, the per-connection write buffer, the size of the JS `res` object (RX-20 lean objects), and the allocator. Each change gets an A/B on the 100k hold and on `bench/gate.sh` (JSON route RPS must not drop more than 3%).
3. **Record** the final rows in `docs/functional-requirements.md` and the README table, with Go version, Node version, CPU and N.

## Non-Goals

- Throughput or latency of streams that send data continuously (token-rate streaming). This PRD is about held, mostly idle connections.
- Base process memory. One V8 isolate cannot get under Go's base RSS.
- Changing the RX-08 rule that a `res` with no JS reference ends its stream.

## Acceptance Criteria

- [ ] AC-1 [local]: `N=100000 node bench/sse-hold.mjs go express fulmine express-rs` holds 100,000 streams for 60 s on every target and prints base RSS, RSS at N, KiB per stream, server CPU seconds over the hold and heartbeat p99 lag. Every stream receives at least 3 heartbeats. proof: `N=100000 HOLD=60 node bench/sse-hold.mjs go express fulmine express-rs` — Evidence: pending.
- [ ] AC-2 [local]: The Go server builds from the pinned `go.mod` with no network access after the first module download. proof: `cd bench/go-sse && go build ./...` — Evidence: pending.
- [ ] AC-3 [local]: At 100,000 idle SSE streams, express-rs RSS is lower than Go `net/http` RSS in the same run. If it misses, the measured per-stream floor and its largest owner are recorded under `## Decisions`. proof: `N=100000 HOLD=60 node bench/sse-hold.mjs go express-rs` — Evidence: pending.
- [ ] AC-4 [local]: At 100,000 idle WebSocket connections (`ws` on express-rs; `gorilla/websocket` or `nhooyr.io/websocket` on Go, pinned), express-rs RSS is lower than Go in the same run, or the floor is recorded. proof: `N=100000 HOLD=60 MODE=ws node bench/sse-hold.mjs go express-rs` — Evidence: pending.
- [ ] AC-5 [local]: The memory changes keep the streaming, backpressure and disconnect tests green on both targets, and the JSON route RPS drops ≤3%. proof: `node --test test/integration/ && TARGET=express node --test test/integration/ && bench/gate.sh` — Evidence: pending.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Go baseline | `node bench/sse-hold.mjs go` → `bench/go-sse/main.go` binary | New bench target | AC-1, AC-2 |
| Lower per-stream RSS | Any SSE/WebSocket app on the default lane: `res.write()` held streams → `src/uv/` connection state | Tunes existing lane state; no new API | AC-3, AC-4 |

## Decisions

- 2026-12-09 (João): target the per-connection RAM row against Go, the one row where express-rs can plausibly win. Base memory and handler throughput stay Go's.
- 2026-12-09 (agent): CPU is recorded, not gated. Expected: idle streams cost ~0 CPU on both; each 15 s heartbeat is 100k writes, which Go spreads across cores and the JS app sends from one thread. A native (Rust-timed) heartbeat would close that gap, but it is a new API, so it needs João's call first.
- 2026-12-09 (agent): RX-16 keeps its Express-relative target (≥60% lower RSS than Node) and its Tokio-lane attribution. This PRD owns the Go comparison, the 100k scale and the libuv-lane cuts, so the two do not measure the same claim twice.

## Execution Phases

#### Phase 1: Go baseline at 100k
**Status:** IN PROGRESS (harness ready; 100k baseline pending)
**Files:** `bench/sse-hold.mjs`, `bench/go-sse/main.go`, `bench/go-sse/go.mod`
**Implementation:** add the `go` and `fulmine` targets, the multi-address client, `VmRSS` reads and the 15 s heartbeat. Run all four targets at 100k on the current default lane to get the starting gap.
- [ ] Four targets hold 100k streams and report per-stream RAM. proof: `cd bench/go-sse && go build ./... && N=100000 HOLD=60 node bench/sse-hold.mjs go express fulmine express-rs` — covers AC-1, AC-2. (Harness & Go server implemented and smoke-tested at `N=100 HOLD=4 HEARTBEAT_MS=1000`; full `N=100000 HOLD=60` run pending.)

#### Phase 2: Cut per-stream memory on the libuv lane
**Status:** NOT STARTED
**Files:** `src/uv/conn.rs`, `src/uv/stream.rs`, `lib/response.js`, `docs/performance-log.md`
**Implementation:** one change per A/B in the order of the RX-16 table, re-measured on the libuv lane.
- [ ] express-rs SSE RSS below Go at 100k, or floor recorded, with no regression. proof: `N=100000 HOLD=60 node bench/sse-hold.mjs go express-rs && bench/gate.sh && node --test test/integration/` — covers AC-3, AC-5.

#### Phase 3: WebSockets and record
**Status:** NOT STARTED
**Files:** `bench/sse-hold.mjs`, `bench/go-sse/main.go`, `docs/functional-requirements.md`, `README.md`
**Implementation:** add `MODE=ws` after RX-18 lands. Copy the final SSE and WebSocket rows into the FR doc and the README.
- [ ] WebSocket row measured and both rows published. proof: `N=100000 HOLD=60 MODE=ws node bench/sse-hold.mjs go express-rs` — covers AC-4.
