use std::{
  collections::HashMap,
  sync::atomic::{AtomicU64, Ordering},
};

use hyper::{body::Bytes, http::request::Parts};
use napi::bindgen_prelude::*;
use napi_derive::napi;
use tokio::sync::oneshot;

/// Counts header materializations across the FFI (RX-02 AC-5).
pub static HEADER_FFI_CALLS: AtomicU64 = AtomicU64::new(0);

pub struct Reply {
  pub status: u16,
  pub headers: Vec<String>,
  pub body: Bytes,
}

/// Opaque request handle. Fields cross into JS only when JS asks for them.
#[napi]
pub struct Request {
  parts: Parts,
  params: Vec<(String, String)>,
  reply: Option<oneshot::Sender<Reply>>,
}

impl Request {
  pub fn new(parts: Parts, params: Vec<(String, String)>, reply: oneshot::Sender<Reply>) -> Self {
    Self { parts, params, reply: Some(reply) }
  }
}

#[napi]
impl Request {
  #[napi(getter)]
  pub fn method(&self) -> &str {
    self.parts.method.as_str()
  }

  /// Path plus query, as Node's `req.url`.
  #[napi(getter)]
  pub fn url(&self) -> &str {
    self.parts.uri.path_and_query().map_or("/", |p| p.as_str())
  }

  #[napi(getter)]
  pub fn path(&self) -> &str {
    self.parts.uri.path()
  }

  #[napi(getter)]
  pub fn raw_query(&self) -> &str {
    self.parts.uri.query().unwrap_or("")
  }

  #[napi]
  pub fn params(&self) -> HashMap<String, String> {
    self.params.iter().cloned().collect()
  }

  #[napi]
  pub fn header(&self, name: String) -> Option<String> {
    HEADER_FFI_CALLS.fetch_add(1, Ordering::Relaxed);
    self.parts.headers.get(name.as_str()).and_then(|v| v.to_str().ok()).map(str::to_owned)
  }

  /// Flat `[name, value, name, value, ...]` list, lower-case names.
  #[napi]
  pub fn headers(&self) -> Vec<String> {
    HEADER_FFI_CALLS.fetch_add(1, Ordering::Relaxed);
    let mut out = Vec::with_capacity(self.parts.headers.len() * 2);
    for (k, v) in &self.parts.headers {
      out.push(k.as_str().to_owned());
      out.push(String::from_utf8_lossy(v.as_bytes()).into_owned());
    }
    out
  }

  /// Sends the response. `headers` is a flat `[name, value, ...]` list.
  #[napi]
  pub fn reply(&mut self, status: u32, headers: Vec<String>, body: Either<String, Buffer>) -> Result<()> {
    let tx = self
      .reply
      .take()
      .ok_or_else(|| Error::from_reason("response already sent"))?;
    let body = match body {
      Either::A(s) => Bytes::from(s),
      Either::B(b) => Bytes::copy_from_slice(&b),
    };
    let _ = tx.send(Reply { status: status as u16, headers, body });
    Ok(())
  }
}

#[napi]
pub fn header_ffi_calls() -> i64 {
  HEADER_FFI_CALLS.load(Ordering::Relaxed) as i64
}
