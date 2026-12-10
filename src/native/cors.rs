//! `cors()` preflight in Rust. JS runs the real `cors` package once at listen against a
//! stub OPTIONS request and sends the headers it set, so the answer matches it exactly.
//! Normal requests still run the JS `cors` layer (it only adds headers).
use http_body_util::Full;
use hyper::{
  body::Bytes,
  header::{self, HeaderMap, HeaderName, HeaderValue},
  http::request::Parts,
  Method, Response, StatusCode,
};
use napi_derive::napi;

#[napi(object)]
pub struct CorsSpec {
  pub status: u16,
  /// `name:value\n` lines, in the order `cors` set them.
  pub headers: String,
  /// No `allowedHeaders` option: echo `Access-Control-Request-Headers` back, as `cors` does.
  pub reflect_headers: bool,
  /// `name:value\n` lines `cors` sets on a non-OPTIONS request (added to native static hits).
  pub simple_headers: String,
}

/// The headers the JS `cors` layer would have set before a later stage answered.
pub fn add_simple(spec: &CorsSpec, h: &mut HeaderMap) {
  for (k, v) in spec.simple_headers.lines().filter_map(|l| l.split_once(':')) {
    if k.eq_ignore_ascii_case("vary") {
      crate::native::compress::vary(h, v);
    } else if let (Ok(k), Ok(v)) = (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(v)) {
      h.insert(k, v);
    }
  }
}

/// Every OPTIONS request is a preflight to `cors` (it does not check the request headers).
pub fn preflight(spec: &CorsSpec, parts: &Parts, powered_by: bool) -> Option<Response<Full<Bytes>>> {
  // A body parser before cors() would read a request body first (400 on bad JSON): leave those to JS.
  // An empty body (Content-Length: 0) parses to {} and changes nothing.
  let has_body = parts.headers.contains_key(header::TRANSFER_ENCODING)
    || parts
      .headers
      .get(header::CONTENT_LENGTH)
      .is_some_and(|v| v.as_bytes() != b"0");
  if parts.method != Method::OPTIONS || has_body {
    return None;
  }
  let mut res = Response::new(Full::new(Bytes::new()));
  *res.status_mut() = StatusCode::from_u16(spec.status).unwrap_or(StatusCode::NO_CONTENT);
  let h = res.headers_mut();
  if powered_by {
    h.insert("x-powered-by", HeaderValue::from_static("Express"));
  }
  for (k, v) in spec.headers.lines().filter_map(|l| l.split_once(':')) {
    if let (Ok(k), Ok(v)) = (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(v)) {
      h.append(k, v);
    }
  }
  let asked = parts.headers.get_all(header::ACCESS_CONTROL_REQUEST_HEADERS);
  let asked: Vec<_> = asked.iter().filter_map(|v| v.to_str().ok()).collect();
  let asked = asked.join(", ");
  // The cors package skips the header when the reflected value is empty.
  if spec.reflect_headers && !asked.is_empty() {
    if let Ok(v) = HeaderValue::from_str(&asked) {
      h.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, v);
    }
  }
  h.insert(header::CONTENT_LENGTH, HeaderValue::from_static("0"));
  Some(res)
}
