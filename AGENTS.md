# express-rs agent rules

Drop-in `express@5` replacement. Rust core (`hyper` + `tokio` + `matchit`) bridged to V8 with `napi` v3. PRDs: `docs/PRDs/`.

Toolchain: Node 24 (`nvm use 24`), Rust 1.96. Build: `npx napi build --platform` (debug) or `npm run build` (release).
Versions are pinned exactly in `Cargo.toml` (`=x.y.z`) and `package.json`. Do not bump a pin without a PRD decision.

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

## Workflow

- Red-green: write the failing test first. Tests use `node --test`.
- Each PRD ends with a hard gate. Do not start the next PRD on a red gate.
- Record decisions under `## Decisions` in the owning PRD, with the date.
