//! `cors()` preflight in Rust. JS runs the real `cors` package once at listen against a
//! stub OPTIONS request and sends the headers it set, so the answer matches it exactly.
//! Normal requests still run the JS `cors` layer (it only adds headers).
use http_body_util::Full;
use hyper::{
  body::Bytes,
  header::{self, HeaderName, HeaderValue},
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
}

/// Every OPTIONS request is a preflight to `cors` (it does not check the request headers).
pub fn preflight(spec: &CorsSpec, parts: &Parts, powered_by: bool) -> Option<Response<Full<Bytes>>> {
  if parts.method != Method::OPTIONS {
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
  if spec.reflect_headers && !asked.is_empty() {
    if let Ok(v) = HeaderValue::from_str(&asked.join(", ")) {
      h.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, v);
    }
  }
  h.insert(header::CONTENT_LENGTH, HeaderValue::from_static("0"));
  Some(res)
}
