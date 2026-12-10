//! `express.json()` / `express.urlencoded()` fast path: Rust buffers a small body before
//! dispatch, so JS gets it in one call instead of a chunk stream. V8 still parses it through
//! the real body-parser (JSON.parse beats building objects across the FFI; errors stay exact).
use hyper::{header, http::request::Parts};
use napi_derive::napi;

#[napi(object)]
#[derive(Clone)]
pub struct BodySpec {
  /// Content-Type essences, lower case (body-parser's default `type`).
  pub types: Vec<String>,
  /// body-parser `limit` in bytes. Larger bodies stream to JS, which answers 413.
  pub limit: u32,
}

/// True when a stage wants this body: known length within its limit, matching type, not encoded.
pub fn wants(specs: &[BodySpec], parts: &Parts) -> bool {
  let h = &parts.headers;
  let Some(len) = h
    .get(header::CONTENT_LENGTH)
    .and_then(|v| v.to_str().ok())
    .and_then(|v| v.parse::<u64>().ok())
  else {
    return false;
  };
  let encoded = h
    .get(header::CONTENT_ENCODING)
    .and_then(|v| v.to_str().ok())
    .is_some_and(|v| !v.eq_ignore_ascii_case("identity"));
  let Some(ctype) = h.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()) else {
    return false;
  };
  let essence = ctype.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
  !encoded
    && specs
      .iter()
      .any(|s| len <= s.limit as u64 && s.types.contains(&essence))
}
