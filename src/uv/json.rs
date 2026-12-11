//! A synchronous JSON handler can return its reply through the callback that ran it.
//! The JS parser opts in at listen. A miss keeps the original body for Express.
use super::*;
use hyper::header;

impl Server {
  pub(super) fn json_reply(&self, parts: &Parts, body: &RequestBody) -> Option<Response<Full<Bytes>>> {
    let route = self.native.json.as_ref()?;
    if self.bypass_tier0.get() {
      return None;
    }
    let text = if route.method == "GET" {
      // Express evaluates freshness after the handler, so validators need the full reply path.
      if self.native.lowered.len() != 0
        || parts.method != hyper::Method::GET
        || parts.uri.authority().is_some()
        || parts.headers.contains_key(header::IF_NONE_MATCH)
        || parts.headers.contains_key(header::IF_MODIFIED_SINCE)
      {
        return None;
      }
      parts.uri.path_and_query()?.as_str()
    } else {
      route.text(parts, body)?
    };
    match self.json_frame(text) {
      Ok(Some(frame)) => self.json_response(frame),
      Ok(None) => return None,
      Err(_) => None,
    }
    .or_else(|| Some(plain(StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error")))
  }

  fn json_frame(&self, text: &str) -> Result<Option<String>> {
    let env = self.env;
    // SAFETY: same loop thread and live async context as Server::call. No JS values escape the scope.
    unsafe {
      let mut scope = ptr::null_mut();
      check(sys::napi_open_handle_scope(env, &mut scope))?;
      let result = self.call_json(text);
      sys::napi_close_handle_scope(env, scope);
      result
    }
  }

  unsafe fn call_json(&self, text: &str) -> Result<Option<String>> {
    let env = self.env;
    let (mut arg, mut func, mut recv, mut out) = (ptr::null_mut(), ptr::null_mut(), ptr::null_mut(), ptr::null_mut());
    check(sys::napi_create_string_utf8(
      env,
      text.as_ptr().cast(),
      text.len() as isize,
      &mut arg,
    ))?;
    check(sys::napi_get_reference_value(env, self.handler, &mut func))?;
    check(sys::napi_get_global(env, &mut recv))?;
    JS_DISPATCHES.fetch_add(1, Ordering::Relaxed);
    let status = sys::napi_make_callback(env, self.ctx, recv, func, 1, &arg, &mut out);
    if status == sys::Status::napi_pending_exception {
      let mut err = ptr::null_mut();
      sys::napi_get_and_clear_last_exception(env, &mut err);
      sys::napi_fatal_exception(env, err);
    }
    check(status)?;
    Option::<String>::from_napi_value(env, out)
  }

  fn json_response(&self, frame: String) -> Option<Response<Full<Bytes>>> {
    // Three ASCII status digits followed by the freshly serialized JSON.
    let bytes = Bytes::from(frame);
    let status = StatusCode::from_bytes(bytes.get(..3)?).ok()?;
    let body = bytes.slice(3..);
    let mut res = Response::new(Full::new(Bytes::new()));
    *res.status_mut() = status;
    let h = res.headers_mut();
    h.insert("x-powered-by", HeaderValue::from_static("Express"));
    if let Some(spec) = &self.tier0.cors {
      crate::native::cors::add_simple(spec, h);
    }
    h.insert(
      header::CONTENT_TYPE,
      HeaderValue::from_static("application/json; charset=utf-8"),
    );
    h.insert(header::CONTENT_LENGTH, HeaderValue::from(body.len()));
    h.insert(
      header::ETAG,
      HeaderValue::from_str(&crate::etag::etag(&body, true)).ok()?,
    );
    *res.body_mut() = Full::new(body);
    Some(res)
  }

  // Accept only one complete, small HTTP/1.1 message. Hyper handles larger heads,
  // partial input, pipelines and all subsequent requests after the first miss.
  pub(super) fn json_body<'a>(&self, data: &'a [u8]) -> Option<&'a str> {
    let route = self.native.json.as_ref()?;
    if self.bypass_tier0.get() || data.len() > 8192 {
      return None;
    }
    let mut headers = [httparse::EMPTY_HEADER; 24];
    let mut req = httparse::Request::new(&mut headers);
    let httparse::Status::Complete(end) = req.parse(data).ok()? else {
      return None;
    };
    if req.method? != route.method || req.path? != route.path || req.version != Some(1) {
      return None;
    }
    let body = &data[end..];
    if body.is_empty() || body.len() > route.limit as usize {
      return None;
    }
    if !simple_headers(req.headers, body.len()) {
      return None;
    }
    std::str::from_utf8(body).ok()
  }

  pub(super) fn json_wire(&self, text: &str) -> Option<Vec<u8>> {
    use std::io::Write;
    let frame = match self.json_frame(text) {
      Ok(frame) => frame?,
      Err(_) => return Some(b"HTTP/1.1 500 Internal Server Error\r\ncontent-length: 0\r\n\r\n".to_vec()),
    };
    let (code, body) = frame.split_at(3);
    let status = StatusCode::from_bytes(code.as_bytes()).unwrap();
    let mut out = Vec::with_capacity(body.len() + 240);
    write!(out, "HTTP/1.1 {status}\r\nx-powered-by: Express\r\n").unwrap();
    if self.tier0.cors.is_some() {
      out.extend_from_slice(b"access-control-allow-origin: *\r\n");
    }
    write!(
      out,
      "content-type: application/json; charset=utf-8\r\ncontent-length: {}\r\netag: {}\r\ndate: {}\r\n\r\n{body}",
      body.len(),
      crate::etag::etag(body.as_bytes(), true),
      httpdate::fmt_http_date(std::time::SystemTime::now())
    )
    .unwrap();
    Some(out)
  }
}

// Leave all framing except a single exact Content-Length to hyper.
fn simple_headers(headers: &[httparse::Header<'_>], size: usize) -> bool {
  let (mut length, mut json, mut host) = (false, false, false);
  for h in headers {
    if h.name.eq_ignore_ascii_case("content-length") {
      if length
        || !h.value.iter().all(u8::is_ascii_digit)
        || std::str::from_utf8(h.value).ok().and_then(|s| s.parse::<usize>().ok()) != Some(size)
      {
        return false;
      }
      length = true;
    } else if h.name.eq_ignore_ascii_case("content-type") {
      if json || !h.value.eq_ignore_ascii_case(b"application/json") {
        return false;
      }
      json = true;
    } else if h.name.eq_ignore_ascii_case("host") {
      if host || h.value.is_empty() {
        return false;
      }
      host = true;
    } else if [
      "transfer-encoding",
      "connection",
      "expect",
      "upgrade",
      "content-encoding",
      "trailer",
    ]
    .iter()
    .any(|n| h.name.eq_ignore_ascii_case(n))
    {
      return false;
    }
  }
  length && json && host
}

#[cfg(test)]
#[test]
fn direct_requests_need_one_exact_body() {
  let h = |name, value| httparse::Header { name, value };
  let base = [
    h("Host", b"localhost"),
    h("Content-Length", b"12"),
    h("Content-Type", b"application/json"),
  ];
  assert!(simple_headers(&base, 12));
  assert!(!simple_headers(&base, 11));
  assert!(!simple_headers(&base, 13));
  for name in [
    "HOST",
    "Content-Length",
    "Content-Type",
    "Transfer-Encoding",
    "Connection",
    "Expect",
    "Upgrade",
    "Content-Encoding",
    "Trailer",
  ] {
    let mut headers = base.to_vec();
    headers.push(h(name, b"12"));
    assert!(!simple_headers(&headers, 12), "{name}");
  }
}
