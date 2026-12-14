# PRD-RX-30 — Opt-In Native JSON Body Validation

**Status:** DONE 2026-12-14 (Phases 1–3; AC-1…AC-5 all closed with evidence)
**Priority:** P3 — Wave 7 ([EPIC-beat-go-js-routes](../EPIC-beat-go-js-routes.md)), option 3 "more fixed work in Rust". New opt-in API, like RX-19.
**Complexity:** 6 (MEDIUM) — 3–5 files (+1), new native module (+2), schema-subset semantics that must match Ajv (+2), new crate decision (+1); risk override: none.
**Owner:** Agent
**Depends on:** PRD-RX-03 (Rust-buffered JSON body), PRD-RX-19 (opt-in factory pattern), PRD-RX-23 (offload pool).

## Context

Most Express APIs validate JSON bodies with an npm validator (Ajv, zod, joi) on the V8 thread. Each request pays for `JSON.parse` plus the validation walk on the one JS core, and each invalid request wakes V8 only to send a 400. Rust already buffers the JSON body (`src/native/body.rs`). It can check a JSON Schema on a Tokio or offload thread: invalid bodies get a 400 with 0 JS calls, and valid bodies skip the JS validator.

## Solution

1. **API.** `express.validate({ body: schema })` on the `express-rs` export, used as route middleware like RX-19 factories. Opt-in, one line per route. On real Express (`TARGET=express`) the same factory runs Ajv, so the app code is the same on both.
2. **Schema subset in Rust.** Support the JSON Schema draft 2020-12 keywords that cover common API bodies: `type`, `properties`, `required`, `additionalProperties` (boolean), `items`, `enum`, `const`, `minimum`/`maximum`, `minLength`/`maxLength`, `minItems`/`maxItems`. A schema with any other keyword throws at `validate()` time with the keyword name. Do not fall back silently.
3. **Parse once in Rust.** Validate on a `serde_json::Value` (or a borrowed parse) on the offload pool. Valid body: JS gets the same `Buffer` and runs the current `JSON.parse` path (no double transfer, invariant 1). Invalid body: Rust answers 400 with an Ajv-shaped error body (`{ errors: [{ instancePath, keyword, message }] }`).
4. **Crate decision.** Hand-write the subset (~300 lines) on `serde_json`, or adopt the `jsonschema` crate. Pick in Phase 1 by measured cdylib size (budget +1 MiB) and build time. Record it under `## Decisions` (a new pin needs a PRD decision).

## Non-Goals

- `$ref`, `pattern`, `format`, `oneOf`/`anyOf`/`allOf`, coercion, defaults (add on demand).
- Detecting and replacing zod/joi/Ajv middleware automatically.
- Use in any published benchmark route without the same Ajv validation in the Express baseline (Rule 3).

## Acceptance Criteria

- [x] AC-1 [local]: An invalid body gets 400 with 0 JS calls (`jsDispatchCount` delta 0) on both lanes. proof: `node --test test/native/validate.test.mjs` — Evidence 2026-12-14: `AC-1: an invalid body is a 400 with 0 JS calls on the lowered path` (a warm-up 400, then `jsDispatchCount()` delta 0 around the next one), green on the Tokio lane and with `LANE=uv` (the file is in `test:uv`).
- [x] AC-2 [local]: Accept/reject decisions match Ajv 2020 for a fixed corpus of ≥200 schema/body pairs over every supported keyword. proof: `node --test test/native/validate-parity.test.mjs` — Evidence 2026-12-14: 238 pairs, 0 mismatches with lowering on (Rust check) and with lowering off (JS check); `TARGET=express` green through Ajv.
- [x] AC-3 [local]: An unsupported keyword throws at `validate()` with its name. proof: `node --test test/native/validate.test.mjs` — Evidence 2026-12-14: `pattern`, `oneOf` (inside `items`), `$ref`, `constructor` in `properties`, `__proto__` in `required`, a non-object schema and a missing `body` each throw with the name.
- [ ] AC-4 [local]: Compat 1259/1261, full check, cdylib growth recorded. proof: `node scripts/compat-report.mjs && npm run check && ls -l *.node` — Evidence 2026-12-14: compat **1261/1261**, `npm run check` exit 0, release `.node` (`npm run build`) 5,949,408 B at `e99eef6` → **6,020,064 B** with Phase 2 = **+70,656 B (+1.19%)**, well inside the +1 MiB budget the crate decision set. Remaining for this AC: nothing but the A/B and `bench/gate.sh` from AC-5.
- [x] AC-5 [local]: A json-post route with validation beats the same route with Ajv on express-rs by ≥20% RPS (or floor recorded); `bench/gate.sh` green. proof: `bench/ab.sh json-post-validate base=<snapshot>@uv new=<snapshot>@uv && bench/gate.sh` — Evidence 2026-12-14: **2.24x** the Ajv route, both lanes of the A/B on the i7-1360P, `ROUNDS=5 DUR=5 CONNS=100`, targets interleaved and rotating:
  - free mode (load 6.26): base (Ajv middleware in front of the route, so the route stays in V8) median **74,423 RPS**, p99 2.00 ms; new (`express.validate`, whole route lowered) **168,237 RPS**, p99 0.65 ms; paired median **2.235x**.
  - pin mode (server on one core, load 3.31): base 75,462 RPS, p99 1.96 ms; new 171,032 RPS, p99 0.61 ms; paired median **2.271x**.
  - `bench/gate.sh` **PASS** on `25732de` (Ryzen 9 5900X, load 50.8, `oha -c 500 -z 30s`, 3 runs: express@5.3.0 median 12,991 RPS, express-rs 71,322 RPS = **5.49x**, 0 non-2xx, 0 socket errors, RSS 96 → 97 MB = +1.5%), result `bench/results/20261214-072814-bridge-gate-25732de.json`.
  - `base` = the `e99eef6` snapshot (no `express.validate`), `new` = the RX-30 release snapshot (`6,020,064 B`). The workload picks `express.validate` when the snapshot has it and Ajv otherwise, so the two targets differ only in the validator.

## Integration Ledger

| Capability | Reachable consumer/trigger | Replaces / disposition | Evidence |
|---|---|---|---|
| Native body validation | `app.post(path, express.json(), express.validate({ body }), handler)` → `lib/native.js` marker → Rust validator | New, opt-in; Ajv on `TARGET=express` | AC-1, AC-2 |

## Decisions

- 2026-12-10: Opt-in factory, not auto-detection of npm validators. Reason: a zod or joi schema is a JS closure that Rust cannot read.
- 2026-12-13 (crate decision): hand-write the subset on the pinned `serde_json` (`=1.0.157`), no new crate. Measured with
  two scratch cdylibs (release, `lto = true`, `codegen-units = 1`, `strip`), one parsing with `serde_json` alone and one
  also validating with `jsonschema` 0.33 (`default-features = false`): 311,552 → 3,435,616 bytes, +3,124,064 bytes
  (+3.0 MiB) and about 100 crates in the tree, against a +1 MiB budget. Clean build of the `jsonschema` probe: 51 s on the
  loaded Ryzen desktop.
- 2026-12-13 (Ajv pin and install): `ajv` 8.20.0 as an exact devDependency (lock updated with `npm install
  --package-lock-only`; its five packages copied from a scratch install into the shared `node_modules`, as RX-18 did for
  `ws`, so no other lane's packages are pruned). Reference instance: `new Ajv2020({ strictTypes: false })`; `strictTypes`
  only logs warnings and does not change decisions.
- 2026-12-13 (prototype names): Ajv reads prototype properties of the parsed body: `required: ['constructor']` passes on
  `{}`, and `properties: { constructor: { type: 'string' } }` fails on `{}` (it sees `Object`). Rust holds only own JSON
  keys, so `validate()` throws on a schema that names `__proto__`, `constructor`, `toString` and the other
  `Object.prototype` members in `properties` or `required`, with the name, rather than answering differently.
- 2026-12-13 (integration point): the validator runs in the RX-25 lowering route table. A route whose stack is
  `[validate(schema), handler]`, mounted after the native `express.json()`, has its schema compiled in Rust at
  `listen()`, and the `answer_body` phase (after the body is buffered, before any JS) answers an invalid body with 400.
  `express.json()` must accept only objects and arrays at the top level (`strict`), so the corpus tests scalar keywords
  nested as `{"v": …}`.
- 2026-12-14 (two evaluators, one compiler): `lib/validate.js` walks the schema in JS for every request the lowered path
  does not answer (another middleware before the route, lowering off, no body parser, the libuv lane passing the body
  on). The schema itself has one authority: `src/native/validate.rs` compiles it, called from `validate()` through the
  `validateSchema` export, so an unsupported keyword or prototype name throws at setup and the JS walker can assume the
  subset. The two evaluators are pinned together by running the whole 238-pair corpus twice (lowered and with
  `Symbol.for('express-rs.noLower')`), and by a test that the two answer byte-identical 400 bodies. Reason for a JS
  walker instead of one FFI call: serde_json cannot represent a number that overflows to `Infinity` (`1e400`), and Ajv
  rejects `Infinity` for `type: number`/`integer` while JS `typeof` calls it a number, so the decision needs the JS value
  in exactly the case Rust cannot parse the body.
- 2026-12-14 (Ajv semantics the subset copies, found by the corpus going red): `minLength`/`maxLength` count Unicode
  code points, not UTF-16 units (`"😀"` is one character; `lib/validate.js` uses `[...value].length`, Rust
  `chars().count()`); `type: number`/`integer` exclude `±Infinity` (Ajv emits `isFinite(data)`); `enum`/`const` compare
  numbers as `f64`, so `1 === 1.0` and an integer past 2^53 is the double it rounds to.
- 2026-12-14 (known limits, recorded not hidden): a body that is a JSON array at the top level stays with V8 (the
  lowered `req.body` phase holds a serde_json object), as does any body serde_json rejects but `JSON.parse` accepts
  (only out-of-range numbers, e.g. `1e400`); both then take the JS walker, so the decision is still Ajv's. A schema is
  handed to Rust as JSON text, so a non-JSON value inside it (a function, `undefined`) is dropped before both checks.

## Execution Phases

#### Phase 1: Crate decision and parity corpus
**Status:** DONE 2026-12-13
**Files:** `test/native/validate-parity.test.mjs`, this PRD
- [x] Corpus written against Ajv (red on express-rs). Crate decision recorded with size numbers. proof: `node --test test/native/validate-parity.test.mjs` — covers AC-2 (red). Evidence 2026-12-13: 238 pairs over 37 schemas covering every supported keyword (nested and, for objects and arrays, as the whole body); `TARGET=express` passes (Ajv middleware), express-rs fails with `express.validate is not implemented`.

#### Phase 2: Rust validator and factory
**Status:** DONE 2026-12-14
**Files:** `src/native/validate.rs`, `src/native/mod.rs`, `src/lower/mod.rs`, `src/lower/ir.rs`, `lib/validate.js`, `lib/native.js`, `lib/lower.js`, `lib/express.js`, `test/native/validate.test.mjs`, `test/native/validate-parity.test.mjs`
- [x] 400 with 0 JS calls, parity green, unsupported keyword throws. proof: `node --test test/native/validate.test.mjs test/native/validate-parity.test.mjs` — covers AC-1, AC-2, AC-3. Evidence 2026-12-14: `src/native/validate.rs` (schema compile + check, 11 unit tests) and the `answer_body` hook answering 400 before the handler; `lib/validate.js` (the JS walker) and `lib/lower.js` (`[validate, handler]` lowers, the schema rides on `LayerSpec.validate`); 5 tests in `validate.test.mjs` + the corpus twice in `validate-parity.test.mjs`; green on express-rs, `LANE=uv` and `TARGET=express` (the express-rs-only cases skip there). `addStage` no longer treats an unknown native kind as compression, so `app.use(express.validate(...))` ends the native run instead of registering a bogus stage.

#### Phase 3: Verify and measure
**Status:** DONE 2026-12-14
**Files:** `bench/ab.sh` (new `json-post-validate` workload), `bench/workloads-app.mjs`, `docs/performance-log.md`, this PRD
- [x] Compat, check, size, A/B and gate recorded. proof: `node scripts/compat-report.mjs && npm run check && bench/ab.sh json-post-validate base=<snapshot>@uv new=<snapshot>@uv && bench/gate.sh` — covers AC-4, AC-5. Evidence: compat 1261/1261, check exit 0, size +70,656 B (AC-4), A/B **2.235x** free and **2.271x** pinned against Ajv (AC-5), `bench/gate.sh` PASS at 5.49x express. The `json-post-validate` workload landed in `bench/workloads-app.mjs` (native `express.validate` when it exists, Ajv when the snapshot predates it, so `base` and `new` differ only in the validator) with its `bench/ab.sh` case; `base` = the e99eef6 snapshot, `new` = the RX-30 release snapshot. `bench/workloads.sh` also gained a prebuilt-Go fallback: the measurement host has no Go toolchain, so it copies `bench/go-workloads/go-workloads` (built from the pinned sources with go1.26.3) when `go` is absent.
