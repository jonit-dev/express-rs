//! `express.cache()` (RX-19): 200 responses to `GET`, kept in memory until their TTL ends.
//! The JS layer decides what is cacheable and stores the reply. The native stage then answers a repeat
//! request without a JS call. Both use the key `url \n vary header values`, so a repeat that Rust sees is
//! the one the JS layer stored. State is per process.
use std::{
  collections::HashMap,
  sync::{Arc, Mutex},
  time::{Duration, Instant},
};

use http_body_util::Full;
use hyper::{
  body::Bytes,
  header::{self, HeaderName, HeaderValue},
  http::request::Parts,
  Method, Response,
};
use napi::bindgen_prelude::Buffer;
use napi_derive::napi;

use crate::panic;

// ponytail: fixed caps keep a stream of distinct query strings from growing memory without bound.
// Raise them (or add an LRU) when a real workload needs a bigger cache.
const MAX_ENTRIES: usize = 1024;
const MAX_BODY: usize = 1024 * 1024;

/// Request headers that make a stored reply the wrong answer: JS answers those (304, 206, 412) or the handler does.
/// `Cookie` is one only when the cache does not vary on it.
const SKIPPED: [HeaderName; 7] = [
  header::AUTHORIZATION,
  header::IF_NONE_MATCH,
  header::IF_MODIFIED_SINCE,
  header::IF_MATCH,
  header::IF_UNMODIFIED_SINCE,
  header::IF_RANGE,
  header::RANGE,
];

struct Entry {
  headers: Vec<(HeaderName, HeaderValue)>,
  body: Bytes,
  expires: Instant,
}

pub struct Store {
  ttl: Duration,
  vary: Vec<HeaderName>,
  map: Mutex<HashMap<String, Arc<Entry>>>,
}

impl Store {
  fn live(&self, key: &str) -> Option<Arc<Entry>> {
    let entry = panic::lock(&self.map).get(key)?.clone();
    (entry.expires > Instant::now()).then_some(entry)
  }

  fn put(&self, key: String, headers: &str, body: Bytes) {
    if body.len() > MAX_BODY {
      return;
    }
    let headers = headers
      .lines()
      .filter_map(|l| l.split_once(':'))
      .filter_map(|(k, v)| {
        Some((
          HeaderName::from_bytes(k.as_bytes()).ok()?,
          HeaderValue::from_str(v).ok()?,
        ))
      })
      .collect();
    let now = Instant::now();
    let mut map = panic::lock(&self.map);
    if map.len() >= MAX_ENTRIES && !map.contains_key(&key) {
      map.retain(|_, e| e.expires > now);
      if map.len() >= MAX_ENTRIES {
        return;
      }
    }
    map.insert(
      key,
      Arc::new(Entry {
        headers,
        body,
        expires: now + self.ttl,
      }),
    );
  }

  /// The key of a request: what the JS layer builds from `req.originalUrl` and `req.headers`.
  fn key(&self, parts: &Parts) -> String {
    let mut key = parts.uri.path_and_query().map_or("/", |p| p.as_str()).to_owned();
    for name in &self.vary {
      key.push('\n');
      let mut values = parts.headers.get_all(name).iter().filter_map(|v| v.to_str().ok());
      if let Some(first) = values.next() {
        key.push_str(first);
        for v in values {
          key.push_str(", ");
          key.push_str(v);
        }
      }
    }
    key
  }
}

#[napi(object)]
pub struct CachedReply {
  /// `name:value\n` lines.
  pub headers: String,
  pub body: Buffer,
}

/// The store the JS layer owns. `addCache` hands the same one to the server.
#[napi]
pub struct ResponseCache {
  inner: Arc<Store>,
}

#[napi]
impl ResponseCache {
  #[napi(constructor)]
  pub fn new(ttl_ms: u32, vary: Vec<String>) -> Self {
    Self {
      inner: Arc::new(Store {
        ttl: Duration::from_millis(u64::from(ttl_ms)),
        vary: vary
          .iter()
          .filter_map(|n| HeaderName::from_bytes(n.as_bytes()).ok())
          .collect(),
        map: Mutex::default(),
      }),
    }
  }

  #[napi(catch_unwind)]
  pub fn get(&self, key: String) -> Option<CachedReply> {
    let e = self.inner.live(&key)?;
    let headers = e
      .headers
      .iter()
      .filter_map(|(k, v)| Some(format!("{}:{}\n", k.as_str(), v.to_str().ok()?)))
      .collect();
    Some(CachedReply {
      headers,
      body: Buffer::from(e.body.to_vec()),
    })
  }

  #[napi(catch_unwind)]
  pub fn put(&self, key: String, headers: String, body: Buffer) {
    self.inner.put(key, &headers, Bytes::copy_from_slice(&body));
  }
}

/// The native stage: a stored reply for a plain `GET`, or None (JS answers).
pub struct CacheStage(Arc<Store>);

impl CacheStage {
  pub fn new(cache: &ResponseCache) -> Self {
    Self(cache.inner.clone())
  }

  pub fn answer(&self, parts: &Parts) -> Option<Response<Full<Bytes>>> {
    let h = &parts.headers;
    let cookie = h.contains_key(header::COOKIE) && !self.0.vary.contains(&header::COOKIE);
    if parts.method != Method::GET || cookie || SKIPPED.iter().any(|n| h.contains_key(n)) {
      return None;
    }
    let entry = self.0.live(&self.0.key(parts))?;
    let mut res = Response::new(Full::new(entry.body.clone()));
    for (k, v) in &entry.headers {
      res.headers_mut().append(k.clone(), v.clone());
    }
    Some(res)
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  fn store(ttl_ms: u64) -> Store {
    Store {
      ttl: Duration::from_millis(ttl_ms),
      vary: vec![header::ACCEPT],
      map: Mutex::default(),
    }
  }

  fn parts(uri: &str, accept: &str) -> Parts {
    let req = hyper::Request::get(uri).header("accept", accept).body(()).unwrap();
    req.into_parts().0
  }

  #[test]
  fn key_holds_url_and_vary_values() {
    let s = store(1000);
    assert_eq!(s.key(&parts("/a?x=1", "text/html")), "/a?x=1\ntext/html");
  }

  #[test]
  fn entry_expires_after_ttl() {
    let s = store(20);
    s.put("k".into(), "content-type:text/plain\n", Bytes::from_static(b"hi"));
    assert!(s.live("k").is_some());
    std::thread::sleep(Duration::from_millis(40));
    assert!(s.live("k").is_none());
  }

  #[test]
  fn big_bodies_and_a_full_map_are_not_stored() {
    let s = store(60_000);
    s.put("big".into(), "", Bytes::from(vec![0; MAX_BODY + 1]));
    assert!(s.live("big").is_none());
    for i in 0..MAX_ENTRIES + 5 {
      s.put(i.to_string(), "", Bytes::new());
    }
    assert_eq!(panic::lock(&s.map).len(), MAX_ENTRIES);
  }
}
