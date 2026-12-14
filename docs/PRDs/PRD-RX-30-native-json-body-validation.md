# PRD-RX-30 — Opt-In Native JSON Body Validation

**Status:** IN PROGRESS (Phase 1 done 2026-12-13: corpus red on express-rs, green on Express; hand-written validator chosen)
**Priority:** P3 — Wave 7 ([EPIC-beat-go-js-routes](EPIC-beat-go-js-routes.md)), option 3 "more fixed work in Rust". New opt-in API, like RX-19.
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

- [ ] AC-1 [local]: An invalid body gets 400 with 0 JS calls (`jsDispatchCount` delta 0) on both lanes. proof: `node --test test/native/validate.test.mjs` — Evidence: pending.
- [ ] AC-2 [local]: Accept/reject decisions match Ajv 2020 for a fixed corpus of ≥200 schema/body pairs over every supported keyword. proof: `node --test test/native/validate-parity.test.mjs` — Evidence: pending.
- [ ] AC-3 [local]: An unsupported keyword throws at `validate()` with its name. proof: `node --test test/native/validate.test.mjs` — Evidence: pending.
- [ ] AC-4 [local]: Compat 1259/1261, full check, cdylib growth recorded. proof: `node scripts/compat-report.mjs && npm run check && ls -l *.node` — Evidence: pending.
- [ ] AC-5 [local]: A json-post route with validation beats the same route with Ajv on express-rs by ≥20% RPS (or floor recorded); `bench/gate.sh` green. proof: `bench/ab.sh json-post-validate base=<snapshot>@uv new=<snapshot>@uv && bench/gate.sh` — Evidence: pending.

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

## Execution Phases

#### Phase 1: Crate decision and parity corpus
**Status:** DONE 2026-12-13
**Files:** `test/native/validate-parity.test.mjs`, this PRD
- [x] Corpus written against Ajv (red on express-rs). Crate decision recorded with size numbers. proof: `node --test test/native/validate-parity.test.mjs` — covers AC-2 (red). Evidence 2026-12-13: 238 pairs over 37 schemas covering every supported keyword (nested and, for objects and arrays, as the whole body); `TARGET=express` passes (Ajv middleware), express-rs fails with `express.validate is not implemented`.

#### Phase 2: Rust validator and factory
**Status:** NOT STARTED
**Files:** `src/native/validate.rs`, `src/native/mod.rs`, `lib/native.js`, `test/native/validate.test.mjs`
- [ ] 400 with 0 JS calls, parity green, unsupported keyword throws. proof: `node --test test/native/validate.test.mjs test/native/validate-parity.test.mjs` — covers AC-1, AC-2, AC-3.

#### Phase 3: Verify and measure
**Status:** NOT STARTED
**Files:** `bench/ab.sh` (new `json-post-validate` workload), `bench/workloads-app.mjs`, `bench/express-baseline.mjs`, `docs/performance-log.md`, this PRD
- [ ] Compat, check, size, A/B and gate recorded. proof: `node scripts/compat-report.mjs && npm run check && bench/ab.sh json-post-validate base=<snapshot>@uv new=<snapshot>@uv && bench/gate.sh` — covers AC-4, AC-5.
