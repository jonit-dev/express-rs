# PRD-RX-15 — JSON POST Throughput and Native Route Pre-Match

**Status:** IN PROGRESS (pre-match landed; throughput targets carried by RX-21/RX-22)
**Priority:** P1 — raised 2026-12-09 for the beat-fulmine goal: fulmine's headline row is 1,000 routes (up to 17x Express), where a JS layer walk loses by an order of magnitude (AC-6). Also the FR "JSON POST + validation + CORS ≥5x RPS, ≥50% lower p99" target and FR-2.2 (native radix routing) are open. Measured 1.97x RPS (RX-03). The drop-in product works without it.
**Complexity:** 6 (MEDIUM) — 6–10 files (+2), routing state shared across Rust and JS (+2), compat-suite regression risk on every change (+2 judged); risk override: none.
**Owner:** Agent
**Depends on:** PRD-RX-13 (the `json-post` workload at 1 and 4 cores). PRD-RX-06 internal pool work runs before or inside this PRD (same files: `lib/request.js`, `lib/response.js`).

## Context

A JSON POST enters JS. RX-02 reuses `express@5.3.0` for the router and every helper, so Express's JS overhead stays (RX-02 Decisions). FR-2.2 asks that route matching run in a Rust `matchit` radix tree before V8 is invoked.

**Conflict (C1 in the FR doc):** RX-02 keeps the Express layer stack in JS, because middleware order and `next('route')` need the full ordered stack, which `matchit` cannot express. A Rust matcher cannot replace the stack without breaking FR-1.2. Today `matchit` serves only the RX-01 routes and the RX-03 fast paths (`src/server.rs:119`).

What Rust can do without breaking order: know when **no** JS layer can match (method miss, path miss with no catch-all, 404) and answer that without V8, and pass a pre-matched route hint into JS so Express skips layers it would test and reject.

## Solution

1. **Profile first.** Record where `json-post` spends CPU at 1 and 4 cores (`bench/profile-top.mjs`): Express layer walk, `path-to-regexp` tests, body FFI, JSON parse, response write, TSFN hop. Record the top 5 in `docs/performance-log.md`.
2. **Route compile (FR-2.2), required for AC-6:** at `listen()`, export the app's route table (method, path, layer index) to Rust. Rust compiles it to `matchit`. When the app has no catch-all middleware that could answer, a miss returns Express's default 404 from Rust. A hit passes the matched layer index to JS. Any app shape Rust cannot model safely falls back to the full JS walk, chosen once at `listen()`. Copy fulmine.js's eligibility rules (its `docs/performance.md`), which already hold under the Express suite: the path is a plain string or has whole-segment params (`/users/:id` yes, `/:from-:to`, `*splat` and `{}` groups no); inside a mounted router, nothing registered after the route can match the same path (`/users/:id` then `/users/me` both fall back); case-insensitive routing serves only the registered case natively. Precompute the middleware chain in front of each compiled route at `listen()`, so a request walks a list, not a match per layer.
3. **Other top costs:** fix in measured order, one A/B per change on `bench/gate.sh`.

## Non-Goals

- Replacing the Express router or `path-to-regexp` in JS.
- Pooling user-visible `req`/`res` (conflict C2, held by RX-06 until João decides).

## Acceptance Criteria

- [x] AC-1 [local]: The vendored Express suite still passes 1259/1261 after every kept change. proof: `node scripts/compat-report.mjs` — Evidence: 2026-12-09 at `27654cd` and `bed6917`: 1259/1261.
- [x] AC-2 [local]: `json-post` reaches ≥5x RPS against `express@5.3.0` at 4 cores. If it misses, the measured ceiling and the top remaining cost are recorded under `## Decisions`. proof: `npm run bench -- json-post` — Evidence: official `npm run bench` 2026-12-09 at `bed6917`: json-post@4c 1.68x express (28,792 vs 17,098). Missed; ceiling and top cost under Decisions.
- [ ] AC-3 [local]: `json-post` p99 is ≥50% lower than `express@5.3.0` at the same load. proof: `npm run bench -- json-post` — Evidence: ❌ official `npm run bench` 2026-12-09 at `bed6917`: @4c p99 6.5 vs 9.0 ms (28% lower); @1c 8.8 vs 9.0 ms.
- [ ] AC-4 [local]: `json-post` RPS is within 10% of `fulmine.js` at 1 core and above it at 4 cores. proof: `npm run bench -- json-post` — Evidence: ❌ official `npm run bench` 2026-12-09 at `bed6917`: @1c 0.29x fulmine, @4c 0.48x.
- [ ] AC-5 [local]: If pre-match lands, an unmatched path on an app with no catch-all returns the Express 404 body with 0 JS calls, and `next('route')` and middleware order tests stay green on both targets. proof: `node --test test/integration/prematch.test.mjs` and `TARGET=express node --test test/integration/` — Evidence: partial. Pre-match landed in JS (`lib/prematch.js`); `prematch.test.mjs` keeps order, `next('route')`, OPTIONS, rewrites and mounts green on both targets. The native 404 (0 JS calls) landed on the libuv lane in RX-21 (2026-12-10, `test/integration/uv-tier0.test.mjs`: byte-for-byte equal to real Express, 0 JS calls, falls back to the JS walk for any app shape or route added after `listen()` that it cannot model); the Tokio lane keeps the JS 404 until RX-22 makes the libuv lane the plain-HTTP default.
- [ ] AC-6 [local]: `routes-1000` (1,000 routes with a param each, fulmine's "up to 17x" row) is ≥1.0x `fulmine.js` in the same run. proof: `npm run bench -- routes-1000` — Evidence: ❌ official `npm run bench` 2026-12-09 at `bed6917`: routes-1000 28,672 vs fulmine 64,352 = 0.45x (5.02x express, was 1.13x before pre-match).

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Route pre-match | `app.listen()` `lib/express.js` → route table export → `matchit` in `src/server.rs` | Adds a hint; the JS layer walk stays the fallback for app shapes Rust cannot model | AC-5 |

## Decisions

- 2026-12-09 (agent): FR-2.2 is built as a **pre-match hint plus a native 404**, not a replacement router. Reason: conflict C1. FR-1.2 (full routing semantics, 99.8% compat) outranks the speed target.
- 2026-12-09 (João, architecture adopted): [dual-lane hybrid](../architecture.md). This PRD is Layer 1. Besides the chain, `listen()` gives each compiled route a tier: 0 (no JS: static, preflight, native 404, RX-19 limit and cache), 1 (JS on the same stack), 2 (Tokio offload, then JS). Both lanes read the same compiled table.

- 2026-12-09 (agent, measured): pre-match is a per-router segment trie in JS (`lib/prematch.js`), not a `matchit` hint. `matchit` returns one best match, but Express needs every layer that could match (`next('route')`, OPTIONS Allow, a literal after a param). The JS trie costs no FFI call. The native 404 needs Rust to own the table and to see routes added after listen, so it moves to RX-21's compiled table.
- 2026-12-09 (agent, measured, AC-2 ceiling): json-post@4c tops out at 1.68x express on the Tokio lane. Top remaining costs: the TSFN hop (21% of the JS thread on JSON POST), the napi class calls (about 245–430 ns each, five per request), and the router still iterating every layer (one cheap `match()` call each on routes-1000). All three are removed by the libuv lane's compiled dispatch (RX-21/RX-22), not by more JS work.

## Execution Phases

#### Phase 1: Profile and plan
**Status:** DONE (RX-20 profile, `docs/performance-log.md`)
**Files:** `docs/performance-log.md`
**Implementation:** profile at 1 and 4 cores, and on `routes-1000`. Rank the costs after the route compile.
- [ ] Top 5 costs recorded for both core counts. proof: `node bench/profile-top.mjs json-post` — covers the plan for AC-2..AC-4.

#### Phase 2: Pre-match and top-cost fixes
**Status:** IN PROGRESS (JS pre-match done; native 404 moves to RX-21)
**Files:** `src/server.rs`, `lib/express.js`, `lib/request.js`, `lib/response.js`, `test/integration/prematch.test.mjs`
**Implementation:** red test first for the native 404 and for the eligibility rules (each fallback case keeps Express order). Route compile, then the other top costs, one A/B each.
- [ ] Compat holds and the pre-match behaves like Express. proof: `node scripts/compat-report.mjs && node --test test/integration/` — covers AC-1, AC-5.

#### Phase 3: Measure against the target
**Status:** DONE (official run 2026-12-09; AC-3/4/6 missed, carried by RX-21/RX-22)
**Files:** `docs/performance-log.md`, `docs/functional-requirements.md`
- [ ] Target met or ceiling recorded. proof: `npm run bench -- json-post routes-1000` — covers AC-2, AC-3, AC-4, AC-6.
