# PRD-RX-27 — Flat Binary ABI Between Rust and V8 (V8 Fast Path)

**Status:** NOT STARTED
**Priority:** P3 — Wave 7 post-launch epic ([EPIC-beat-go-js-routes](EPIC-beat-go-js-routes.md)); shrinks FFI marshaling cost on routes that cannot leave V8 (closures, npm packages, dynamic JS) with zero user code changes.
**Complexity:** 7 (HIGH) — 6–10 files (+2), new binary frame codec across Rust and JS (+2), lock-free ring buffer and slot-reuse lifetime state across Tokio and V8 (+2), cross-request buffer isolation security boundary (+1); risk override: cross-request memory leak if retained `req`/`res` references read an overwritten buffer slot.
**Owner:** Agent
**Depends on:** PRD-RX-20 (lean `req`/`res` shapes), PRD-RX-22 (libuv lane cutover), PRD-RX-23 (batched Tokio return queue).

## Context

Architecture: [architecture.md](../architecture.md), Horizon (Wave 7) — V8 Fast Path. Dynamic JS routes (closures, `morgan`, `passport`, custom npm middleware) cannot be lowered to Tier 0b in RX-25. Even with lean `req`/`res` objects (RX-20) and same-thread libuv dispatch (RX-21), reading `req.method`, `req.params`, `req.query`, headers, and writing status/headers/body crosses napi function boundaries.

Replacing per-field napi calls with a flat binary scratch slab (`ArrayBuffer` on the single-threaded libuv lane; lock-free `SharedArrayBuffer` ring buffer on the Tokio lane) lets Rust pack parsed `(offset, len)` integers in bulk while JS reads `Uint32Array` slots and decodes UTF-8 strings lazily only when accessed (`AGENTS.md` Rule 2).

## Solution

1. **Profile V8-bound FFI overhead first:**
   - Profile dynamic V8-bound `hello` and `json-post` routes on both lanes via `bench/profile-top.mjs` to measure exact napi entry/exit and string allocation share before modifying the ABI.
2. **Flat binary frame layout (`src/abi_frame.rs`, `lib/abi_frame.js`):**
   - Map an aligned binary scratch slab (`ArrayBuffer` on libuv lane; atomic head/tail `SharedArrayBuffer` ring buffer on Tokio lane) via `napi` v3 without changing user JS code.
   - Ingress frame per request: `(slab_id, generation, method_code, compiled_route_idx, path_off, path_len, query_off, query_len, param_count, params_off, header_count, headers_off)` followed by packed `(key_off, key_len, val_off, val_len)` integers and raw UTF-8 slice data.
   - Egress frame for `res.status`/`res.set`/`res.json`/`res.send`: JS writes integer status, header offsets, and body buffer into a paired outbound slot before returning, removing extra napi setter calls.
3. **Preserve Rule 2 (lazy FFI) & RX-20 lifetime safety:**
   - JS accesses fields from `Uint32Array` on demand; untouched headers/query strings never decode UTF-8 or allocate JS strings.
   - Enforce generation-checked slot ownership: before Rust recycles a ring slot, any retained `req`/`res` handle reads via generation-checked fallback or snapshots accessed data into V8 heap first, ensuring retained `setTimeout(() => req.headers)` references never read another request's bytes.

## Non-Goals

- Pooling or reusing user-visible JS `req`/`res` wrapper objects (rejected in RX-06 / FR conflict C2).
- Decoding all headers/query pairs eagerly at request entry (violates `AGENTS.md` Rule 2).
- Breaking `napi` v3 ABI stability across Node 22/24/26.

## Acceptance Criteria

- [ ] AC-1 [local]: CPU profiles of V8-bound `hello-v8` and `json-post-v8` record FFI marshaling share before and after in `docs/performance-log.md`. proof: `node bench/profile-top.mjs hello-v8` — Evidence: pending.
- [ ] AC-2 [local]: Lazy FFI invariant holds — a V8 route that never reads headers or query performs 0 string decodes and 0 header FFI calls. proof: `node --test test/integration/lazy.test.mjs` — Evidence: pending.
- [ ] AC-3 [local]: Cross-request isolation holds — retaining `req`/`res` past `res.end()` under 1,000 parallel requests never reads overwritten ring-buffer bytes from another request. proof: `node --test test/integration/lifetime.test.mjs` — Evidence: pending.
- [ ] AC-4 [local]: Express 5 compat suite (`1259/1261`) and full test suite pass on both lanes (`tokio` and `uv`). proof: `node scripts/compat-report.mjs && npm test` — Evidence: pending.
- [ ] AC-5 [local]: V8-bound `hello` and `json-post` RPS improves ≥10% (or measured floor recorded under `## Decisions`) with zero regression on Tier 0 / Tier 0b routes. proof: `npm run bench -- hello json-post` — Evidence: pending.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| libuv flat `ArrayBuffer` frame | V8-bound route entry (`src/uv/` → `lib/request.js`, `lib/response.js`) | Replaces per-field napi getters/setters on hot path while keeping lazy fallback | AC-2, AC-5 |
| Tokio `SharedArrayBuffer` ring | Tokio batched JS dispatch (`src/server.rs` → `lib/bridge.js`) | Packs batched ingress metadata into shared ring; preserves generation-checked lifetime | AC-3, AC-4 |

## Decisions

- 2026-12-09 (epic): Keep only codec changes that win a measured A/B on V8-bound routes without weakening Rule 2 lazy FFI or RX-20 cross-request isolation.

## Execution Phases

#### Phase 1: Profile & libuv `ArrayBuffer` flat frame
**Status:** NOT STARTED
**Files:** `src/abi_frame.rs`, `lib/abi_frame.js`, `lib/request.js`, `lib/response.js`, `docs/performance-log.md`
**Implementation:** Profile V8-bound `hello` and `json-post`, prototype fixed-stride `ArrayBuffer`/`Uint32Array` ingress+egress slots on the libuv lane, and keep lazy UTF-8 decode on property access.
- [ ] FFI share profiled and libuv flat frame passes lazy FFI checks. proof: `node bench/profile-top.mjs hello-v8 && node --test test/integration/lazy.test.mjs` — covers AC-1, AC-2.

#### Phase 2: Tokio `SharedArrayBuffer` ring & lifetime isolation
**Status:** NOT STARTED
**Files:** `src/server.rs`, `src/request.rs`, `lib/bridge.js`, `test/integration/lifetime.test.mjs`
**Implementation:** Red test for ring-slot wraparound with retained `req`/`res` handles first; add lock-free atomic ring buffer for Tokio lane with generation-checked snapshot fallback before slot reuse.
- [ ] Retained `req`/`res` lifetime isolation and full compat + integration suite green on both lanes. proof: `node --test test/integration/lifetime.test.mjs && node scripts/compat-report.mjs && npm test` — covers AC-3, AC-4.

#### Phase 3: A/B benchmark & verify
**Status:** NOT STARTED
**Files:** `docs/performance-log.md`, `docs/PRDs/PRD-RX-27-flat-binary-abi.md`
**Implementation:** Run A/B benchmark on V8-bound `hello` and `json-post` against direct napi baseline, record final numbers (or floor), and run `npm run check`.
- [ ] V8-bound RPS gain (or floor) recorded and full repository check passes. proof: `npm run bench -- hello json-post && npm run check` — covers AC-5.
