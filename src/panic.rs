//! Panic isolation (RX-11). A Rust panic must never abort the Node process.
//! Exports use `#[napi(catch_unwind)]`: a panic becomes a JS `Error`. napi codes it
//! `GenericFailure`, so `lib/panic.js` asks `takePanic()` to re-code it `ERR_RX_PANIC`.
use std::{
  cell::Cell,
  sync::{Mutex, MutexGuard, Once, PoisonError, RwLock, RwLockReadGuard, RwLockWriteGuard},
};

use napi_derive::napi;

thread_local! {
  static PANICKED: Cell<bool> = const { Cell::new(false) };
}

/// Chains the default hook (it still prints the panic to stderr) and marks the panicking thread.
#[napi_derive::module_init]
fn install_hook() {
  static ONCE: Once = Once::new();
  ONCE.call_once(|| {
    let prev = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
      PANICKED.set(true);
      prev(info);
    }));
  });
}

/// True once if this thread panicked since the last call. Tells a panic `Error` from any other.
#[napi(catch_unwind)]
pub fn take_panic() -> bool {
  PANICKED.replace(false)
}

// Poison recovery for the request path. Every guarded value is only replaced or cleared in
// one step (a flag, an `Option`, a `Vec::clear`), so a panic while holding the lock leaves
// it consistent. Taking the data from a poisoned lock is sound; unwrapping would panic again.
pub fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
  m.lock().unwrap_or_else(PoisonError::into_inner)
}

pub fn read<T>(l: &RwLock<T>) -> RwLockReadGuard<'_, T> {
  l.read().unwrap_or_else(PoisonError::into_inner)
}

pub fn write<T>(l: &RwLock<T>) -> RwLockWriteGuard<'_, T> {
  l.write().unwrap_or_else(PoisonError::into_inner)
}

#[cfg(feature = "test-hooks")]
mod hooks {
  use std::sync::atomic::{AtomicBool, Ordering};

  use napi_derive::napi;

  static CONNECTION_ARMED: AtomicBool = AtomicBool::new(false);
  static UV_READ_ARMED: AtomicBool = AtomicBool::new(false);
  static UV_CLOSE_ARMED: AtomicBool = AtomicBool::new(false);

  /// Test-only (feature `test-hooks`). "export": panic in this export.
  /// "connection": the next request's connection task panics.
  /// "uv-read": the next libuv read callback panics. "uv-close": the next connection close callback panics.
  #[napi(js_name = "__panic", catch_unwind)]
  pub fn panic_hook(place: String) {
    match place.as_str() {
      "connection" => CONNECTION_ARMED.store(true, Ordering::SeqCst),
      "uv-read" => UV_READ_ARMED.store(true, Ordering::SeqCst),
      "uv-close" => UV_CLOSE_ARMED.store(true, Ordering::SeqCst),
      _ => panic!("test-hooks panic at {place}"),
    }
  }

  /// Called at the start of every request; fires once after `__panic("connection")`.
  pub fn fire_connection() {
    if CONNECTION_ARMED.swap(false, Ordering::SeqCst) {
      panic!("test-hooks panic in a connection task");
    }
  }

  /// Called in the libuv read callback; fires once after `__panic("uv-read")`.
  pub fn fire_uv_read() {
    if UV_READ_ARMED.swap(false, Ordering::SeqCst) {
      panic!("test-hooks panic in a libuv read callback");
    }
  }

  /// Called in the connection close callback; fires once after `__panic("uv-close")`.
  pub fn fire_uv_close() {
    if UV_CLOSE_ARMED.swap(false, Ordering::SeqCst) {
      panic!("test-hooks panic in a libuv close callback");
    }
  }
}

#[cfg(feature = "test-hooks")]
pub use hooks::{fire_connection, fire_uv_close, fire_uv_read};

#[cfg(test)]
mod tests {
  use std::sync::{Arc, Mutex, RwLock};

  use super::*;

  #[test]
  fn poisoned_locks_are_recovered() {
    let m = Arc::new(Mutex::new(1));
    let l = Arc::new(RwLock::new(vec![1]));
    let (m2, l2) = (m.clone(), l.clone());
    let _ = std::thread::spawn(move || {
      let _a = m2.lock().unwrap();
      let _b = l2.write().unwrap();
      panic!("poison both");
    })
    .join();
    assert!(m.is_poisoned() && l.is_poisoned());
    assert_eq!(*lock(&m), 1);
    assert_eq!(read(&l).len(), 1);
    write(&l).clear();
    assert!(read(&l).is_empty());
  }
}
