//! RX-18: the libuv lane hands an upgraded socket's input to JS on its own stack. The lane runs on the V8 thread,
//! so it calls the JS callback itself (`napi_make_callback`) between two passes over the connection, with no
//! threadsafe-function queue and no extra loop turn. The callback takes `(err, chunk)`, as the threadsafe sink does.
use std::{ptr, sync::Arc};

use napi::{
  bindgen_prelude::{Result, ToNapiValue},
  sys::{self, napi_env, napi_ref, napi_value},
  Env,
};

use super::check;
use crate::upgrade::Event;

/// The events a lane has queued for JS and the callback to deliver them to.
pub(crate) type Events = (Arc<LocalTarget>, Vec<Event>);

/// A strong reference to the JS callback, deleted with the socket. Only the V8 thread uses it.
pub struct LocalTarget {
  env: napi_env,
  func: napi_ref,
}

// SAFETY: the libuv lane creates, calls and drops it on the V8 thread; the `Send` bound only lets it ride in the
// handoff structs that the Tokio lane shares the type with.
unsafe impl Send for LocalTarget {}
// SAFETY: as above, nothing reads it from another thread.
unsafe impl Sync for LocalTarget {}

impl LocalTarget {
  pub fn new(env: Env, func: napi::bindgen_prelude::Function<'_>) -> Result<Self> {
    let mut reference = ptr::null_mut();
    // SAFETY: `func` is a live function value of `env`, and this runs on the V8 thread (a napi call).
    unsafe {
      let value = ToNapiValue::to_napi_value(env.raw(), func)?;
      check(sys::napi_create_reference(env.raw(), value, 1, &mut reference))?;
    }
    Ok(Self {
      env: env.raw(),
      func: reference,
    })
  }

  /// Calls the JS callback once per event, in order. Call it with no borrow held: JS may re-enter the lane.
  pub fn deliver(&self, events: Vec<Event>) {
    for event in events {
      self.call(event);
    }
  }

  fn call(&self, event: Event) {
    let env = self.env;
    // SAFETY: on the loop (V8) thread inside a libuv callback, as napi_make_callback requires; the scope holds the
    // temporaries.
    unsafe {
      let mut scope = ptr::null_mut();
      sys::napi_open_handle_scope(env, &mut scope);
      let mut null = ptr::null_mut();
      sys::napi_get_null(env, &mut null);
      let args = match event {
        Event::Data(n) => number(env, n).map(|n| [null, n]),
        Event::End => Some([null, null]),
        Event::Fail(reason) => error(env, &reason).map(|e| [e, null]),
      };
      if let Some(args) = args {
        let (mut func, mut recv, mut out) = (ptr::null_mut(), ptr::null_mut(), ptr::null_mut());
        if sys::napi_get_reference_value(env, self.func, &mut func) == sys::Status::napi_ok
          && sys::napi_get_global(env, &mut recv) == sys::Status::napi_ok
        {
          let st = sys::napi_make_callback(env, ptr::null_mut(), recv, func, 2, args.as_ptr(), &mut out);
          if st == sys::Status::napi_pending_exception {
            let mut err = ptr::null_mut();
            sys::napi_get_and_clear_last_exception(env, &mut err);
            sys::napi_fatal_exception(env, err);
          }
        }
      }
      sys::napi_close_handle_scope(env, scope);
    }
  }
}

impl Drop for LocalTarget {
  fn drop(&mut self) {
    // SAFETY: the reference is live and owned by this value; the V8 thread drops it.
    unsafe { sys::napi_delete_reference(self.env, self.func) };
  }
}

/// SAFETY: inside an open handle scope of `env`, on the V8 thread.
unsafe fn number(env: napi_env, n: u32) -> Option<napi_value> {
  let mut out = ptr::null_mut();
  (sys::napi_create_uint32(env, n, &mut out) == sys::Status::napi_ok).then_some(out)
}

/// SAFETY: as `number`.
unsafe fn error(env: napi_env, reason: &str) -> Option<napi_value> {
  let (mut msg, mut out) = (ptr::null_mut(), ptr::null_mut());
  (sys::napi_create_string_utf8(env, reason.as_ptr().cast(), reason.len() as isize, &mut msg) == sys::Status::napi_ok
    && sys::napi_create_error(env, ptr::null_mut(), msg, &mut out) == sys::Status::napi_ok)
    .then_some(out)
}
