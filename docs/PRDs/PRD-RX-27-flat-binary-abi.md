# PRD-RX-27 — Flat Binary ABI Between Rust and V8 (V8 Fast Path)

**Status:** DONE (2026-12-10; AC-5 records a measured floor, see Decisions)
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

- [x] AC-1 [local]: CPU profiles of V8-bound `hello-v8` and `json-post-v8` record FFI marshaling share before and after in `docs/performance-log.md`. proof: `node bench/profile-top.mjs <file.cpuprofile>` — Evidence: ✅ `node --cpu-prof` on the laptop (i7-1360P, `uv` lane, server pinned to cpu 0, `oha -c 100 -z 8s`). Share of V8-thread self time in the `lib/panic.js` guard wrapper (every napi call of a request, with its native time): `hello` 23.3% -> 11.8% (`bodyText` was in the json-post profile and is dropped, see Decisions). Napi calls per request (wrapper on `Request.prototype`, 100 requests): `hello` `method`, `url`, 2x `header`, `reply` (5) -> `reply` (1); `json-post` `method`, `url`, `header` x2 (content-type, origin: present), `takeBody`, `reply` (6) -> `header` x2, `takeBody`, `reply` (4); `realistic-stack` 21 -> 8 (with curl's headers). Table in `docs/performance-log.md`.
- [x] AC-2 [local]: Lazy FFI invariant holds — a V8 route that never reads headers or query performs 0 string decodes and 0 header FFI calls. proof: `node --test test/integration/lazy.test.mjs` — Evidence: ✅ `lazy.test.mjs` 4 tests pass on `tokio` and `uv` (the RX-02 AC-5 test: 0 `headers()` calls for a route that reads no headers; new RX-27 test: absent headers cost 0 `header` calls, 60 present headers are all read, none missed). It fails on the unchanged build (4 calls, expected 0). No header, query or param string is built per request.
- [x] AC-3 [local]: Cross-request isolation holds — retaining `req`/`res` past `res.end()` under 1,000 parallel requests never reads overwritten ring-buffer bytes from another request. proof: `node --test test/integration/lifetime.test.mjs` — Evidence: ✅ n/a by design: no shared slab or ring exists (Decisions). Every dispatch value is an immutable JS primitive, and the `Request` handle keeps its own owned copy of the head, so a retained `req` cannot read another request's bytes. `lifetime.test.mjs` passes on both lanes.
- [x] AC-4 [local]: Express 5 compat suite (`1259/1261`) and full test suite pass on both lanes (`tokio` and `uv`). proof: `node scripts/compat-report.mjs && npm test` — Evidence: ✅ `LANE=tokio` and `LANE=uv node scripts/compat-report.mjs` (run from a path without a dot directory: `send` treats `.claude/` in the worktree path as a dotfile and fails `res.download`): 1259/1261 on both lanes. `npm run check`: 259 Tokio tests pass; the one failure was the 20 ms SSE timing test under machine load 39, which passes 3 of 3 when run alone (`--test-name-pattern 'within 20 ms'`, `tokio` and `uv`).
- [x] AC-5 [local]: V8-bound `hello` and `json-post` RPS improves ≥10% (or measured floor recorded under `## Decisions`) with zero regression on Tier 0 / Tier 0b routes. proof: `bench/ab.sh` interleaved A/B — Evidence: ⚠️ floor recorded: the 10% goal is not met on `json-post` and `api` (and `hello` `uv` is 7%). Desktop confirmation: the coordinator's final official sweep (22:05). Laptop (i7-1360P, `MODE=pin`, 5 interleaved rounds, paired ratio vs main): `hello` 1.070x `uv` / 1.096x `tokio`; `realistic-stack` 1.083x / 1.099x; `json-post` 1.028x / 1.015x (the `bodyText` step that gave 1.046x / 1.078x was dropped); `api` 1.019x / 1.008x. Tier 0 / Tier 0b rows answer before the JS dispatch and run no changed code (not re-measured). Desktop `ab.sh` runs saw machine load 37 to 48 (3,363 req/s on a pinned `hello` that does 72,000 on a quiet host) and are not evidence; details in `docs/performance-log.md`.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Flat dispatch arguments (libuv lane: `napi_make_callback` arguments) | V8-bound route entry (`src/uv/mod.rs` `call` → `lib/express.js` `dispatch` → `lib/request.js`) | Replaces the `method`, `url`, `httpVersion` getters, the `takeBody` probe and most `header` calls; the getters stay as the fallback for the upgrade entry and method codes outside the table | AC-2, AC-5 |
| Tokio flat batch array (stride 5) | Tokio batched JS dispatch (`src/server.rs` `Batch` / `BatchQueue.take` → `lib/express.js` `runBatch`) | Same fields as one flat `Array` per batch instead of an array of handles; `addRoute` queues (`lib/bridge.js`) keep the handle array | AC-3, AC-4 |

## Decisions

- 2026-12-09 (epic): Keep only codec changes that win a measured A/B on V8-bound routes without weakening Rule 2 lazy FFI or RX-20 cross-request isolation.
- 2026-12-10: **No shared slab or ring buffer.** Measured first (`node --cpu-prof`, laptop): the cost is the number of napi crossings, not the encoding. Each crossing is a JS wrapper (`lib/panic.js`), a `napi_unwrap` and type-tag check, argument conversion and a borrow lock. A shared `ArrayBuffer` that JS decodes needs its own crossing to fill, and `Buffer#utf8Write` is itself a native call. So the "flat ABI" is flat dispatch arguments: Rust passes the values JS always reads (head word, url, header bloom) as call arguments (libuv lane) or as a stride-5 array (Tokio lane). Phase 2 ring and `src/abi_frame.rs` / `lib/abi_frame.js` are dropped; AC-3 holds by construction (immutable primitives).
- 2026-12-10: **Head word** (one int32): method code (bits 0-7, 255 = read the getter), `HAS_BODY` (bit 8: Rust buffered the body, so `takeBody` is skipped when 0), HTTP version (bits 9-10). **Header bloom** (two int32): the 64-bit set of `FNV-1a(name)` low 6 and high 6 bits for each request header (and `host` for HTTP/2). JS returns `undefined` for a header whose two bits are not both set, without a napi call. No false negatives (test: 60 headers), false positives cost one call. A route that reads no header makes no header call (Rule 2 holds).
- 2026-12-10 (coordinator triage): **`Request.bodyText(limit)` dropped.** It returned the Rust-buffered JSON body as a string (laptop: `json-post` +4.6% `uv` / +7.8% `tokio` on top of the dispatch arguments) but the JSON body path belongs to the jsonapi lane (`takeJson`), so it is not merged here. Re-measure after that lane lands.
- 2026-12-10: **Rejected after a measured A/B (laptop, pinned, vs the kept build): (a)** fixed-arity `guard()` in `lib/panic.js` instead of `...args`/`apply`: 0.978x on `hello` `uv`, the cost is native not the wrapper. **(b)** `Request.replyText` (no `Either`, no optional argument): 1.006x `hello` `uv`, 0.973x `hello` `tokio`, 0.988x `json-post` `uv` (noise). **(c)** `napi_create_string_latin1` for the url: wrong, hyper lets raw bytes above 0x7f into the path and the getter returns them as UTF-8 (`/café`); no gain to keep. **(d)** a content-type bit in the head word: it would skip the `content-type` header call but ignores a middleware that rewrites `req.headers['content-type']` before `express.json()`; about 2% for that risk (not built).
- 2026-12-10: **Ceiling consult (agy Gemini Neon High, `.afk/agy-rx27-help-1.txt`).** After the dispatch arguments, `hello` and `realistic-stack` sit at 7 to 10% (laptop) and the one remaining crossing is `reply`. agy's ranked levers: (1) raw `napi_create_external` request handle instead of a `#[napi]` class (about +4 to 7%): skipped, it rewrites every `Request` method and conflicts with PRD-RX-06 (request slab). (2) zero-crossing synchronous reply returned through `napi_make_callback` plus lazy `oneshot`/`AbortSlot` (about +5 to 8% `uv`): skipped, medium risk, `uv` only. (3) one packed `headers+body` string with 1-pass UTF-8 read into an arena (+2.5 to 4.5%): `replyText` alone measured no gain. (4) `lazyHeaders` as prototype methods (drops 7 closures and a `Map` per request that reads `req.fresh`): a JS shim change in `lib/request.js` owned by the beatfulmine lane; handed to the coordinator. agy called the shared egress slab a trap (it adds crossings).
- 2026-12-10 (agy gate round 1): `BatchQueue.take` returns a `Taken` type with a `ToNapiValue` impl (no `unsafe` in the napi method), `batch_value` has a `# Safety` section and checks `napi_set_element`, and the leftover `send_reply` helper is gone. `Request::into_dispatch_values` keeps its raw `napi_create_*` calls in `src/request.rs`: both lanes need the same five values and moving the function would not shrink the `unsafe`. It is `unsafe fn` with a `# Safety` section and is called only from `ToNapiValue` impls and `src/uv/mod.rs`.
- 2026-12-10: **AC-5 floor.** The 10% goal is not reached on every row; the floor is the laptop and desktop numbers in the table in `docs/performance-log.md`. Next levers are agy's (1), (2) and (4) above.

## Execution Phases

#### Phase 1: Profile & libuv flat dispatch arguments
**Status:** DONE (2026-12-10)
**Files:** `src/abi_frame.rs`, `lib/abi_frame.js`, `lib/request.js`, `lib/response.js`, `docs/performance-log.md`
**Implementation:** Profile V8-bound `hello` and `json-post`, prototype fixed-stride `ArrayBuffer`/`Uint32Array` ingress+egress slots on the libuv lane, and keep lazy UTF-8 decode on property access.
- [x] FFI share profiled and libuv flat frame passes lazy FFI checks. proof: `node bench/profile-top.mjs hello-v8 && node --test test/integration/lazy.test.mjs` — covers AC-1, AC-2.

#### Phase 2: Tokio flat batch & lifetime isolation (the ring was dropped, see Decisions)
**Status:** DONE (2026-12-10)
**Files:** `src/server.rs`, `src/request.rs`, `lib/bridge.js`, `test/integration/lifetime.test.mjs`
**Implementation:** Red test for ring-slot wraparound with retained `req`/`res` handles first; add lock-free atomic ring buffer for Tokio lane with generation-checked snapshot fallback before slot reuse.
- [x] Retained `req`/`res` lifetime isolation and full compat + integration suite green on both lanes. proof: `node --test test/integration/lifetime.test.mjs && node scripts/compat-report.mjs && npm test` — covers AC-3, AC-4.

#### Phase 3: A/B benchmark & verify
**Status:** DONE (2026-12-10)
**Files:** `docs/performance-log.md`, `docs/PRDs/PRD-RX-27-flat-binary-abi.md`
**Implementation:** Run A/B benchmark on V8-bound `hello` and `json-post` against direct napi baseline, record final numbers (or floor), and run `npm run check`.
- [x] V8-bound RPS gain (or floor) recorded and full repository check passes. proof: `npm run bench -- hello json-post && npm run check` — covers AC-5.
