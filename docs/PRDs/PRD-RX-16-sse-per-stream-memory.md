# PRD-RX-16 — SSE Per-Stream Memory (≥60% Lower RSS Target)

**Status:** NOT STARTED
**Priority:** P2 — the FR "10k concurrent SSE streams ≥60% lower RSS" target fails today: 358 MiB against 249 MiB on Node (RX-08 AC-6), 44% higher, not lower.
**Complexity:** 4 (MEDIUM) — 1–5 files (+1), per-connection state across Tokio and V8 (+2), allocator config across the build boundary (+1 judged); risk override: none.
**Owner:** Agent
**Depends on:** PRD-RX-13 (the `sse-10k` workload with `fulmine.js`), PRD-RX-22 (measure on the default lane).

## Context

RX-08 AC-6 (2026-12-09, release build, Ryzen 9 5900X): 10,000 idle SSE streams for 60 s. express-rs RSS 72 → 358 MiB, JS heap 36 MiB. express RSS 70 → 249 MiB, JS heap 70 MiB. express-rs uses about 29 KiB of RSS per stream against 18 KiB on Node, while its JS heap is half of Node's. So the extra memory is on the Rust side. RX-08 lists unmeasured suspects: hyper connection buffers, the per-stream channel, the per-stream abort TSFN, and allocator arenas across 24 Tokio workers.

The FR target is ≥60% lower RSS than Node: about 100 MiB growth for 10k streams, or ≤10 KiB per stream.

## Solution

1. **Measure per suspect.** Run `sse-10k` with one change at a time and record RSS per stream: Tokio worker count (24 → 4), hyper read and write buffer sizes, channel capacity, one shared abort TSFN instead of one per stream, and allocator choice (system vs `mimalloc`, `jemalloc` arenas). Record the table in `docs/performance-log.md`.
2. **Keep the changes that cut memory** without a JSON route RPS drop above 3% (`bench/gate.sh`). A new allocator crate is a pin change and needs a `## Decisions` entry (AGENTS.md).

## Non-Goals

- Changing the RX-08 rule that a `res` without a JS reference ends its stream (RX-08 Decisions).
- Memory of active streams that send data. This PRD covers idle held streams, as the FR target does.

## Acceptance Criteria

- [ ] AC-1 [local]: The per-suspect RSS table for 10k idle streams is recorded. proof: `npm run bench -- sse-10k` per variant — Evidence: pending.
- [ ] AC-2 [local]: 10k idle streams held 60 s show ≥60% lower RSS growth than `express@5.3.0`. If it misses, the measured floor and the largest remaining owner are recorded under `## Decisions`. proof: `npm run bench -- sse-10k` — Evidence: pending.
- [ ] AC-3 [local]: RSS growth is lower than `fulmine.js` on the same run. proof: `npm run bench -- sse-10k` — Evidence: pending.
- [ ] AC-4 [local]: Streaming, backpressure and disconnect tests stay green on both targets, and the JSON route RPS drops ≤3%. proof: `node --test test/integration/ && TARGET=express node --test test/integration/ && bench/gate.sh` — Evidence: pending.

## Integration Ledger

Integration: unchanged — the work tunes the existing RX-08 streaming path and runtime config, not their entry points.

## Decisions

- 2026-12-09 (João, architecture adopted): [dual-lane hybrid](../architecture.md). Re-measure after PRD-RX-22: on the libuv lane an idle stream holds a `uv_tcp_t` and a hyper connection, with no per-stream channel or abort TSFN. Two of the four suspects disappear there, so run Phase 1 on both lanes.

## Execution Phases

#### Phase 1: Attribute the memory
**Status:** NOT STARTED
**Files:** `bench/sse-hold.mjs`, `docs/performance-log.md`
- [ ] Per-suspect table recorded. proof: `npm run bench -- sse-10k` — covers AC-1.

#### Phase 2: Cut and verify
**Status:** NOT STARTED
**Files:** `src/server.rs`, `src/stream.rs`, `Cargo.toml` (only with a pin decision)
- [ ] Target met or floor recorded, with no regression. proof: `npm run bench -- sse-10k && bench/gate.sh && node --test test/integration/` — covers AC-2, AC-3, AC-4.
