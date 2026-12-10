# PRD-RX-20 — Lean Request Objects and Corked Writes (Layer 4)

**Status:** IN PROGRESS (Phases 1–3 run; AC-1/AC-2 miss 0.6x fulmine, carried by RX-21)
**Priority:** P1 — the goal is beating `fulmine.js`, and JS-handled routes lose most: hello 0.39x and JSON POST 0.42x of fulmine (AC-1, AC-2 open). This PRD's profile is also the go/no-go input for RX-21.
**Complexity:** 6 (MEDIUM) — 6–10 files (+2), object lifetime across Rust and V8 (+2), compat-suite regression risk (+2 judged); risk override: HIGH review, because a lifetime bug in request objects can leak one request's data into another (security boundary).
**Owner:** Agent
**Depends on:** PRD-RX-13 (head-to-head suite). Run before PRD-RX-21. Run in sequence with PRD-RX-15 (both touch `lib/request.js`).

## Context

Architecture: [architecture.md](../architecture.md), Layer 4. Local head-to-head (2026-12-09, details in the architecture doc): fulmine spends about 12.7 µs per hello request, express-rs about 33 µs. Two causes: the thread hop (RX-21 removes it) and the objects we build. This PRD fixes the second, which is lane-independent:

- `lib/request.js` and `lib/response.js` are Node `IncomingMessage`/`ServerResponse` facades. Each request sets up stream state even when the handler never reads a body or writes in pieces.
- Response head and body can leave in more than one write.

fulmine's speed comes from work that does not happen: no `Readable`, no `Writable`, no headers object, no parsed query unless read.

## Solution

1. **Profile first.** CPU profile of hello and JSON POST under load on both threads (`bench/profile-top.mjs`). Record the split in `docs/performance-log.md`: thread hop, facade construction, Express layer walk, `res.json` and ETag, write path. The hop share decides RX-21 (see Decisions).
2. **Stable shapes.** Build `req`/`res` with one fixed property order in the constructor, so V8 keeps one hidden class per object type.
3. **Lazy streams.** Create `Readable` state only when the app reads the body or pipes `req`. Create `Writable` state only on `write()`, `pipe()` or a stream API call. `res.json()`, `res.send()` and `res.end(body)` go straight to the one-shot `reply()` (RX-06 AC-5 borrowed view).
4. **Corked writes.** Status line, headers and body leave in one buffer and one write.
5. One change per A/B on `bench/gate.sh`, in the order the profile gives.

## Non-Goals

- Reusing public `req`/`res` objects (FR doc conflict C2).
- Removing the thread hop (PRD-RX-21) or batching it (PRD-RX-23).
- Route matching (PRD-RX-15).

## Acceptance Criteria

- [ ] AC-1 [local]: hello RPS is ≥0.6x `fulmine.js` in the same interleaved run, one process each (0.39x today). proof: `npm run bench -- hello` — Evidence: ❌ official `npm run bench` 2026-12-09 at `bed6917`: hello 44,820 RPS vs fulmine 93,311 = 0.48x (was 0.39x; 2.06x express). Open: the remaining gap is the hop (24% of the JS thread), RX-21.
- [ ] AC-2 [local]: JSON POST RPS is ≥0.6x `fulmine.js` in the same run (0.42x today). proof: `npm run bench -- json-post` — Evidence: ❌ official `npm run bench` 2026-12-09 at `bed6917`: json-post@4c 28,792 vs 59,999 = 0.48x; @1c 16,473 vs 56,222 = 0.29x. Open, RX-21.
- [x] AC-3 [local]: A route that never reads the body creates no `Readable` state, and a route that answers with `res.json()` creates no `Writable` state. proof: `node --test test/integration/lazy.test.mjs` — Evidence: 2026-12-09 `1c1ca88` + this commit, `lazy.test.mjs` AC-3 red before (`[true, true]`), green after; `res` is an EventEmitter facade, so `_writableState` never exists.
- [x] AC-4 [local]: The vendored Express suite still passes 1259/1261, and the integration tests pass on both targets. proof: `node scripts/compat-report.mjs && npm test` — Evidence: 2026-12-09 at `c160ef5`: compat 1259/1261; `npm test` 121/121 express-rs, 108/108 express.
- [x] AC-5 [local]: A handler that keeps `req` and `res` after the response ends (`setTimeout(() => [req.params, req.headers, res.locals])`) never sees another request's data under 1,000 parallel requests. proof: `node --test test/integration/lifetime.test.mjs` — Evidence: 2026-12-09 `lifetime.test.mjs` 1,000-parallel test passes (ids, params, headers and locals each match their own request).

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Lean `req`/`res` | Every JS-handled request → `lib/request.js`, `lib/response.js` constructors | Replaces eager stream setup | AC-1, AC-3, AC-5 |
| Corked writes | `res.json`/`res.send`/`res.end` → one-shot `reply()` in `src/request.rs` | Replaces split head and body writes | AC-1 |

## Decisions

- 2026-12-09 (João, architecture adopted): Layer 4 of [architecture.md](../architecture.md). Stable shapes and lazy streams yes. Reuse of public objects no (C2).
- 2026-12-09 (agent): AC-1/AC-2 targets are 0.6x, not parity. The 33 µs vs 12.7 µs gap includes the hop, which only RX-21 can remove. Parity is RX-21/RX-22's target.
- 2026-12-09 (agent): RX-21 go/no-go rule. If the Phase 1 profile shows the hop at under 15% of JS-thread time after this PRD's fixes, record that RX-21 is not worth its risk and stop it. Otherwise RX-21 starts.

- 2026-12-09 (agent, measured): RX-21 is GO. After E1–E5 the hop (Rust addon + napi/TSFN glue in `node`) is 24.1% of JS-thread samples on hello and 21.4% on JSON POST (`perf record -t <js tid>`, categorized by DSO/symbol; libc adds 7–9% more). Both are over the 15% rule.
- 2026-12-09 (agent, measured): kept E1 (ETag via `crypto.hash`, +13%), E2 (one hidden class per app, +13%), E3 (memoized `setCharset`/`contentType`, +8%), E5 (lazy `Readable`, AC-3, neutral). Discarded E6 (header-key cache, +1.5%). Each napi-rs 3.17 class call costs about 245–430 ns (class-identity check + native-borrow registration); five per request. Corked writes: hyper sends a full `reply()` head and body with one vectored write, so no JS change was needed.

## Execution Phases

#### Phase 1: Profile
**Status:** DONE
**Files:** `docs/performance-log.md`
- [x] CPU split for hello and JSON POST recorded on both threads, with the hop share. proof: `node bench/profile-top.mjs hello` — covers the plan for AC-1, AC-2 and the RX-21 decision.

#### Phase 2: Lean objects and corked writes
**Status:** DONE
**Files:** `lib/request.js`, `lib/response.js`, `lib/express.js`, `src/request.rs`, `test/integration/lazy.test.mjs`, `test/integration/lifetime.test.mjs`
**Implementation:** red tests for AC-3 and AC-5 first. Then the changes in profile order, one A/B each.
- [x] Lazy objects, no leak, no regression. proof: `node --test test/integration/lazy.test.mjs test/integration/lifetime.test.mjs && node scripts/compat-report.mjs && npm test` — covers AC-3, AC-4, AC-5.

#### Phase 3: Measure against fulmine
**Status:** DONE (targets missed, recorded)
**Files:** `docs/performance-log.md`, `docs/functional-requirements.md`
- [x] Rows recorded and the hop share re-measured for RX-21. proof: `npm run bench -- hello json-post && node bench/profile-top.mjs hello` — covers AC-1, AC-2.
