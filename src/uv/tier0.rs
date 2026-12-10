//! Tier 0 on the libuv lane (RX-21): answers that need neither JS nor I/O, so they run on the
//! V8 thread straight from the request poll. Two exist: the CORS preflight of a leading `cors()`
//! layer (the spec RX-03 built, answered by `native::cors`) and Express's default 404 for a path
//! that no route of an all-simple-routes app can match.
//!
//! The 404 table is a snapshot of the route paths at `listen()`. It answers only while the router
//! still has the same number of layers: `AppRefs::read` asks the live app (a few napi reads, on
//! the 404 path only), so a route or middleware added after `listen()` makes it fall back to the
//! JS walk for good. The same read gives `x-powered-by` as it is now.
use std::{collections::HashMap, ptr};

use http_body_util::Full;
use hyper::{
  body::Bytes,
  header::{self, HeaderValue},
  http::request::Parts,
  Method, Response, StatusCode,
};
use napi::sys::{self, napi_env, napi_ref, napi_value};

use crate::native::cors::{self, CorsSpec};

/// What the lane answers without JS. Built by `UvServer` before `listen()`, immutable afterwards.
#[derive(Default)]
pub struct Tier0 {
  pub app: Option<AppRefs>,
  pub cors: Option<CorsSpec>,
  pub not_found: Option<NotFound>,
}

impl Tier0 {
  /// A reply for this request, or None: JS must see it.
  pub fn answer(&self, parts: &Parts) -> Option<Response<Full<Bytes>>> {
    if parts.method == Method::OPTIONS {
      if let Some(spec) = &self.cors {
        let (_, powered_by) = self.app.as_ref()?.read()?;
        return cors::preflight(spec, parts, powered_by);
      }
    }
    let nf = self.not_found.as_ref()?;
    if !plain_target(parts) || nf.routes.any(parts.uri.path()) {
      return None;
    }
    let (layers, powered_by) = self.app.as_ref()?.read()?;
    (layers == nf.layers).then(|| not_found(parts, powered_by))
  }
}

/// Weak references to the app's router and settings, deleted when the lane lets go of them.
pub struct AppRefs {
  env: napi_env,
  router: napi_ref,
  settings: napi_ref,
}

impl AppRefs {
  /// # Safety
  /// `router` and `settings` are live values of `env`.
  pub unsafe fn new(env: napi_env, router: napi_value, settings: napi_value) -> Option<Self> {
    let mut refs = Self {
      env,
      router: ptr::null_mut(),
      settings: ptr::null_mut(),
    };
    // Weak (count 0): the lane must not keep the app alive; a collected app reads as None.
    let ok = sys::napi_create_reference(env, router, 0, &mut refs.router) == sys::Status::napi_ok
      && sys::napi_create_reference(env, settings, 0, &mut refs.settings) == sys::Status::napi_ok;
    ok.then_some(refs) // on failure Drop deletes the reference that was made
  }

  /// `(router.stack.length, app.enabled('x-powered-by'))` now. None: the app is gone or unreadable.
  pub fn read(&self) -> Option<(u32, bool)> {
    // SAFETY: called on the loop thread (a libuv callback or a napi export); the scope holds the temporaries.
    unsafe {
      let mut scope = ptr::null_mut();
      sys::napi_open_handle_scope(self.env, &mut scope);
      let out = self.read_in_scope();
      sys::napi_close_handle_scope(self.env, scope);
      out
    }
  }

  unsafe fn read_in_scope(&self) -> Option<(u32, bool)> {
    let stack = self.property(self.value(self.router)?, c"stack")?;
    let length = self.property(stack, c"length")?;
    let mut layers = 0u32;
    if sys::napi_get_value_uint32(self.env, length, &mut layers) != sys::Status::napi_ok {
      return None;
    }
    let setting = self.property(self.value(self.settings)?, c"x-powered-by")?;
    let (mut as_bool, mut on) = (ptr::null_mut(), false);
    let ok = sys::napi_coerce_to_bool(self.env, setting, &mut as_bool) == sys::Status::napi_ok
      && sys::napi_get_value_bool(self.env, as_bool, &mut on) == sys::Status::napi_ok;
    ok.then_some((layers, on))
  }

  unsafe fn value(&self, r: napi_ref) -> Option<napi_value> {
    let mut v = ptr::null_mut();
    (sys::napi_get_reference_value(self.env, r, &mut v) == sys::Status::napi_ok && !v.is_null()).then_some(v)
  }

  /// Reads a data property; a getter that throws leaves no exception behind.
  unsafe fn property(&self, object: napi_value, name: &std::ffi::CStr) -> Option<napi_value> {
    let mut v = ptr::null_mut();
    if sys::napi_get_named_property(self.env, object, name.as_ptr(), &mut v) == sys::Status::napi_ok {
      return Some(v);
    }
    let mut err = ptr::null_mut();
    sys::napi_get_and_clear_last_exception(self.env, &mut err);
    None
  }
}

impl Drop for AppRefs {
  fn drop(&mut self) {
    for r in [self.router, self.settings] {
      if !r.is_null() {
        // SAFETY: references this value created in `env`, deleted once, on the loop thread.
        unsafe { sys::napi_delete_reference(self.env, r) };
      }
    }
  }
}

/// The route paths of an app made only of simple routes, and the router's layer count when built.
pub struct NotFound {
  pub routes: Routes,
  pub layers: u32,
}

/// Segment trie of route patterns (`/users/:id`): literals lower-cased, a param is any non-empty segment.
#[derive(Default)]
pub struct Routes {
  lit: HashMap<Box<str>, Routes>,
  param: Option<Box<Routes>>,
  end: bool,
}

impl Routes {
  pub fn insert(&mut self, pattern: &str) {
    let mut node = self;
    for seg in pattern.split('/').skip(1).filter(|s| !s.is_empty()) {
      node = match seg.strip_prefix(':') {
        Some(_) => node.param.get_or_insert_with(Default::default),
        None => node.lit.entry(seg.to_ascii_lowercase().into()).or_default(),
      };
    }
    node.end = true;
  }

  /// True when some route could match `path` (a superset of Express: any case, any trailing slashes).
  pub fn any(&self, path: &str) -> bool {
    let Some(path) = path.strip_prefix('/') else {
      return true; // not a path Express would route: let JS decide
    };
    let path = path.trim_end_matches('/');
    if path.bytes().any(|b| b.is_ascii_uppercase()) {
      self.walk(&path.to_ascii_lowercase())
    } else {
      self.walk(path)
    }
  }

  fn walk(&self, rest: &str) -> bool {
    if rest.is_empty() {
      return self.end;
    }
    let (seg, tail) = rest.split_once('/').map_or((rest, None), |(s, t)| (s, Some(t)));
    let step = |n: &Routes| tail.map_or(n.end, |t| n.walk(t));
    self.lit.get(seg).is_some_and(step) || (!seg.is_empty() && self.param.as_deref().is_some_and(step))
  }
}

/// A request whose 404 text Rust can write exactly: an origin-form target of safe characters
/// (finalhandler would escape or re-encode anything else) and a method Node's parser knows.
fn plain_target(parts: &Parts) -> bool {
  let safe = |b: &u8| b.is_ascii_alphanumeric() || matches!(b, b'/' | b'.' | b'_' | b'~' | b'-');
  parts.uri.authority().is_none()
    && parts.uri.path().starts_with('/')
    && parts.uri.path().bytes().all(|b| safe(&b))
    && matches!(
      parts.method,
      Method::GET | Method::HEAD | Method::POST | Method::PUT | Method::DELETE | Method::PATCH | Method::OPTIONS
    )
}

/// What `finalhandler` sends for a request nothing answered (a HEAD gets the length, not the body).
fn not_found(parts: &Parts, powered_by: bool) -> Response<Full<Bytes>> {
  let body = format!(
    "<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<title>Error</title>\n</head>\n<body>\n<pre>Cannot {} {}</pre>\n</body>\n</html>\n",
    parts.method,
    parts.uri.path()
  );
  let len = HeaderValue::from(body.len());
  let mut res = Response::new(Full::new(if parts.method == Method::HEAD {
    Bytes::new()
  } else {
    body.into()
  }));
  *res.status_mut() = StatusCode::NOT_FOUND;
  let h = res.headers_mut();
  if powered_by {
    h.insert("x-powered-by", HeaderValue::from_static("Express"));
  }
  h.insert(
    header::CONTENT_SECURITY_POLICY,
    HeaderValue::from_static("default-src 'none'"),
  );
  h.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
  h.insert(
    header::CONTENT_TYPE,
    HeaderValue::from_static("text/html; charset=utf-8"),
  );
  h.insert(header::CONTENT_LENGTH, len);
  res
}

#[cfg(test)]
mod tests {
  use super::*;

  fn routes(patterns: &[&str]) -> Routes {
    let mut r = Routes::default();
    patterns.iter().for_each(|p| r.insert(p));
    r
  }

  #[test]
  fn route_trie_is_a_superset_of_express_matching() {
    let r = routes(&["/users/:id", "/users/new/x", "/r1/:a/:b", "/"]);
    for hit in [
      "/users/5",
      "/USERS/5",
      "/users/5/",
      "/users/new/x",
      "/users/new",
      "/r1/a/b",
      "/",
      "//",
    ] {
      assert!(r.any(hit), "{hit}");
    }
    for miss in [
      "/users",
      "/users/",
      "/users/1/2",
      "/r1/a",
      "/r1/a/b/c",
      "/nope",
      "/users//x",
    ] {
      assert!(!r.any(miss), "{miss}");
    }
  }
}
