# express-rs agent rules

Drop-in `express@5` replacement. Rust core (`hyper` + `tokio` + `matchit`) bridged to V8 with `napi` v3. PRDs: `docs/PRDs/`. Architecture: `docs/architecture.md`.
Diagrams in docs (architecture, flows, sequences) are Mermaid code blocks, not ASCII art.

Toolchain: Node 24 (`nvm use 24`), Rust 1.96. Build: `npm run build:debug` or `npm run build` (release).
Pins are exact in `Cargo.toml` (`=x.y.z`) and `package.json`. Bump a pin only with a PRD decision.
Gate before every commit: `npm run check` (Biome, rustfmt, clippy `-D warnings`, cargo unit tests, node tests).

## How to work

1. **Think first.** State assumptions. If a request has two readings, name both. Push back when a simpler way exists. When confused, say what is unclear and ask.
2. **Simplicity.** Minimum code for the ask. No speculative features, single-use abstractions, unrequested options, or handling of impossible cases. If 200 lines can be 50, rewrite.
3. **Surgical.** Touch only what the task needs. Match the existing style. Do not "improve" nearby code. Remove only orphans your change made; mention other dead code.
4. **Goal-driven.** Turn the task into a check: bug → failing test first; refactor → tests green before and after. For multi-step work, write `step → verify: check` lines.
5. **One commit per finished PRD** (or phase), with its evidence in the PRD. Stage files by path: other agents work in this repo.

Guardrails the tools enforce (do not disable a rule to pass; fix the code or record why in the PRD):

- KISS: Biome cognitive complexity ≤ 15 and ≤ 60 lines per function; clippy `cognitive_complexity` ≤ 15, `too_many_lines` ≤ 80.
- YAGNI/DRY: no unused variables or imports (Biome, rustc). `noUnusedFunctionParameters` is off on purpose: Express reads middleware arity (4 params = error handler).
- Do not edit `test/express-compat/test` or `examples` (vendored, checked by `--check-vendored`) or the generated `index.js`/`index.d.ts`.

## Rule 1: napi v3 only

Write napi v3 code. napi v2 syntax (`JsFunction`, `create_threadsafe_function`, `ThreadSafeCallContext`, `JsObject` args) is wrong here.
The snippets below come from the official napi.rs v3 docs and compile against the pinned crates (`src/lib.rs` at the RX-00 commit).

```rust
use std::{sync::Arc, thread};
use napi::{
  bindgen_prelude::*,
  threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode},
};
use napi_derive::napi;

// TSFN without an error argument (CalleeHandled = false).
#[napi]
pub fn call_threadsafe_function(
  tsfn: Arc<ThreadsafeFunction<u32, (), u32, Status, false>>,
) -> Result<()> {
  for n in 0..100 {
    let tsfn = tsfn.clone();
    thread::spawn(move || {
      tsfn.call(n, ThreadsafeFunctionCallMode::Blocking);
    });
  }
  Ok(())
}

// TSFN that reads the JS return value back in Rust.
#[napi]
pub fn call_with_return(callback: ThreadsafeFunction<u32, u32>) {
  thread::spawn(move || {
    callback.call_with_return_value(Ok(1), ThreadsafeFunctionCallMode::Blocking, |ret, _| {
      println!("ret: {:?}", ret);
      Ok(())
    });
  });
}

// A Rust panic becomes a JS exception instead of aborting the process.
#[napi(catch_unwind)]
pub fn panic() {
  panic!("Don't panic");
}
```

TSFN args and return types must be `'static` owned data (`String`, `Buffer`, owned structs). Do not pass `Object<'env>` or `Function<'env>` through a TSFN.
When unsure, read the docs source: `gh api repos/napi-rs/website/contents/content/docs/concepts/threadsafe-function.en.mdx`.

## Rule 2: lazy FFI only

JS gets an opaque Rust request handle. Headers, cookies, query fields and the body cross the boundary only when JS reads them.
Do not build a full headers object per request. A route that never reads headers must cause zero header FFI calls (RX-02 AC-5 counts them).

## Rule 3: no benchmark cheating

Every benchmark route parses its input (for example `:id`) and serializes a fresh payload per request.
No pre-allocated static response bodies, no response caches, no skipped work in the Rust path that the Express baseline does.
Both servers run on the same machine with the same `oha` flags. Report the CPU model and flags with every number.

## Engineering invariants (Rust <-> Node-API)

1. **Keep data in Rust on the hot path.** Static files, CORS preflight, rate limit, cache, compression, TLS and body validation finish in Rust without waking V8. Do not parse bytes into V8 only to hand them back to Rust or to `JSON.stringify` them again.
2. **One wake per batch, never per request.** Rust wakes the V8 thread only when JS is idle (`src/async_queue.rs` single flight). JS runs one batch per event-loop turn and pulls the next one in `setImmediate` (`lib/batch.js`), so timers, I/O and N-API finalizers run between batches. Do not call a TSFN while JS still runs the previous batch: Node then loops inside one poll phase and starves the loop.
3. **Do not pin connection buffers.** Copy small request-head fields off hyper's read buffer when the request is created (`RequestParts::owned`). A zero-copy slice of that buffer keeps 8 KiB per live request (the 1.2 GiB RSS bug). Bodies stay zero-copy (`Bytes`, `Buffer`): do not copy a large body into a V8 string unless JS asks for a string.
4. **Every export uses `#[napi(catch_unwind)]`.** A panic becomes a JS `Error` with code `ERR_RX_PANIC` (`lib/panic.js` guards every export: PascalCase names are classes).
5. **Keep `unsafe` small.** Raw libuv and pointer FFI live in `src/uv/` only; napi trait impls (`ToNapiValue`) are the one other place. Write a `SAFETY:` comment on each new `unsafe` block.
6. **Keep async context and disconnects.** Every Rust-to-JS callback runs in the caller's `AsyncLocalStorage` context, and a TCP disconnect reaches `req` `'aborted'` and `res` `'close'` at once (RX-07, RX-10).
7. **Verify under load, out of process.** An in-process client stops its own load when the loop starves, so it cannot catch starvation. Each perf or runtime change passes `bench/gate.sh` (500 connections, 30 s: zero errors, flat RSS) and `test/gc/loop-fairness.test.mjs`.

## PRD workflow

- Tests use `node --test`; every integration test also runs on real Express (`TARGET=express`).
- Each PRD ends with a hard gate. Do not start the next PRD on a red gate.
- Record decisions under `## Decisions` in the owning PRD, with the date.
