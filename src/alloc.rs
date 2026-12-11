//! PRD-RX-29: lean resident memory. glibc gives every thread that allocates its own malloc arena (up to 8 per core).
//! Tokio workers allocate requests that the V8 thread frees, so freed chunks stay in the owner arena and RSS keeps the
//! load peak. Capping the arena count makes the threads share arenas, which returns that memory to the allocator.
use std::sync::atomic::{AtomicI32, Ordering};

use napi_derive::napi;

/// Arena cap applied at load (0 = left to glibc). A user `MALLOC_ARENA_MAX` wins, so deployments can still tune it.
const ARENA_MAX: i32 = 2;
static APPLIED: AtomicI32 = AtomicI32::new(0);

#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn cap_arenas(n: i32) -> bool {
  const M_ARENA_MAX: i32 = -8; // <malloc.h>
  extern "C" {
    fn mallopt(param: i32, value: i32) -> i32;
  }
  // SAFETY: `mallopt` takes two ints and is thread-safe; it runs at load, before the Tokio runtime starts threads.
  unsafe { mallopt(M_ARENA_MAX, n) == 1 }
}

#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
fn cap_arenas(_: i32) -> bool {
  false
}

#[napi_derive::module_init]
fn tune_allocator() {
  if std::env::var_os("MALLOC_ARENA_MAX").is_none() && cap_arenas(ARENA_MAX) {
    APPLIED.store(ARENA_MAX, Ordering::Relaxed);
  }
}

/// Arena cap this addon applied at load (0: none, because glibc is absent or `MALLOC_ARENA_MAX` is set). Test probe.
#[napi(catch_unwind)]
pub fn arena_cap() -> i32 {
  APPLIED.load(Ordering::Relaxed)
}
