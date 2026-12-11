//! `express.rateLimit()` (RX-19): a fixed-window counter per key, as `express-rate-limit`'s memory store.
//! One `Limiter` backs two users. The JS layer counts every request it sees and sets the headers.
//! The native stage only rejects a key that is already over its limit, so a rejected request costs no JS call.
//! State is per process: a cluster limits each process on its own.
use std::{
  collections::HashMap,
  net::IpAddr,
  sync::{Arc, Mutex},
  time::{Duration, Instant},
};

use http_body_util::Full;
use hyper::{
  body::Bytes,
  header::{self, HeaderValue},
  Response, StatusCode,
};
use napi_derive::napi;

use crate::panic;

pub struct Limiter {
  window: Duration,
  limit: u32,
  state: Mutex<State>,
}

#[derive(Default)]
struct State {
  /// key -> (requests in the window, end of the window)
  keys: HashMap<String, (u32, Instant)>,
  /// When expired keys are dropped next: one pass per window keeps the map bounded.
  sweep_at: Option<Instant>,
}

fn millis_left(end: Instant, now: Instant) -> u32 {
  u32::try_from(end.saturating_duration_since(now).as_millis()).unwrap_or(u32::MAX)
}

impl Limiter {
  fn new(window_ms: u32, limit: u32) -> Self {
    Self {
      window: Duration::from_millis(u64::from(window_ms)),
      limit,
      state: Mutex::default(),
    }
  }

  /// Counts one request: `(requests in this window, ms until the window ends)`.
  fn hit(&self, key: &str) -> (u32, u32) {
    let now = Instant::now();
    let mut state = panic::lock(&self.state);
    if state.sweep_at.is_none_or(|at| now >= at) {
      state.keys.retain(|_, (_, end)| *end > now);
      state.sweep_at = Some(now + self.window);
    }
    let slot = state.keys.entry(key.to_owned()).or_insert((0, now + self.window));
    if slot.1 <= now {
      *slot = (0, now + self.window);
    }
    slot.0 = slot.0.saturating_add(1);
    (slot.0, millis_left(slot.1, now))
  }

  /// Ms until the window ends, when the next request of `key` would be over the limit.
  fn blocked(&self, key: &str) -> Option<u32> {
    let now = Instant::now();
    let state = panic::lock(&self.state);
    let (count, end) = *state.keys.get(key)?;
    (count >= self.limit && end > now).then(|| millis_left(end, now))
  }
}

#[napi(object)]
pub struct Hit {
  pub count: u32,
  pub reset_ms: u32,
}

/// The counter the JS layer owns. `addRateLimit` hands the same one to the server.
#[napi]
pub struct RateLimiter {
  inner: Arc<Limiter>,
}

#[napi]
impl RateLimiter {
  #[napi(constructor)]
  pub fn new(window_ms: u32, limit: u32) -> Self {
    Self {
      inner: Arc::new(Limiter::new(window_ms, limit)),
    }
  }

  #[napi(catch_unwind)]
  pub fn hit(&self, key: String) -> Hit {
    let (count, reset_ms) = self.inner.hit(&key);
    Hit { count, reset_ms }
  }
}

/// The 429 the native stage sends: the head and body `res.status(429).send(message)` gives in Express.
pub struct RateLimitStage {
  limiter: Arc<Limiter>,
  policy: HeaderValue,
  limit: HeaderValue,
  message: Bytes,
  length: HeaderValue,
  /// None: the app turned `etag` off.
  etag: Option<HeaderValue>,
}

impl RateLimitStage {
  pub fn new(limiter: &RateLimiter, message: &str, etag: &str) -> Option<Self> {
    let limiter = limiter.inner.clone();
    let window_s = limiter.window.as_millis().div_ceil(1000);
    Some(Self {
      policy: HeaderValue::from_str(&format!("{};w={window_s}", limiter.limit)).ok()?,
      limit: HeaderValue::from(limiter.limit),
      length: HeaderValue::from(message.len()),
      message: Bytes::copy_from_slice(message.as_bytes()),
      etag: (!etag.is_empty())
        .then(|| HeaderValue::from_str(etag))
        .transpose()
        .ok()?,
      limiter,
    })
  }

  /// The 429 for a client already over its limit; None passes the request on (JS counts it).
  pub fn reject(&self, ip: IpAddr, powered_by: bool) -> Option<Response<Full<Bytes>>> {
    let wait_ms = self.limiter.blocked(&ip.to_string())?;
    let seconds = HeaderValue::from(wait_ms.div_ceil(1000));
    let mut res = Response::new(Full::new(self.message.clone()));
    *res.status_mut() = StatusCode::TOO_MANY_REQUESTS;
    let h = res.headers_mut();
    if powered_by {
      h.insert("x-powered-by", HeaderValue::from_static("Express"));
    }
    h.insert("ratelimit-policy", self.policy.clone());
    h.insert("ratelimit-limit", self.limit.clone());
    h.insert("ratelimit-remaining", HeaderValue::from_static("0"));
    h.insert("ratelimit-reset", seconds.clone());
    h.insert(header::RETRY_AFTER, seconds);
    h.insert(
      header::CONTENT_TYPE,
      HeaderValue::from_static("text/html; charset=utf-8"),
    );
    h.insert(header::CONTENT_LENGTH, self.length.clone());
    if let Some(etag) = &self.etag {
      h.insert(header::ETAG, etag.clone());
    }
    Some(res)
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn counts_per_key_and_blocks_after_limit() {
    let l = Limiter::new(60_000, 2);
    assert_eq!(l.blocked("a"), None);
    assert_eq!(l.hit("a").0, 1);
    assert_eq!(l.blocked("a"), None);
    assert_eq!(l.hit("a").0, 2);
    assert!(l.blocked("a").is_some());
    assert_eq!(l.blocked("b"), None);
  }

  #[test]
  fn a_new_window_starts_at_zero() {
    let l = Limiter::new(20, 1);
    l.hit("a");
    assert!(l.blocked("a").is_some());
    std::thread::sleep(Duration::from_millis(40));
    assert_eq!(l.blocked("a"), None);
    assert_eq!(l.hit("a").0, 1);
  }
}
