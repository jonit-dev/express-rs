//! A synchronous JSON handler can return its reply through the callback that ran it.
//! The JS parser opts in at listen. A miss keeps the original body for Express.
use super::*;

impl Server {
  pub(super) fn json_reply(
    &self,
    parts: &Parts,
    body: &RequestBody,
    peer: std::net::SocketAddr,
  ) -> Option<Response<Full<Bytes>>> {
    let route = self.native.json.as_ref()?;
    if self.bypass_tier0.get() {
      return None;
    }
    if route.method == "GET" && self.native.lowered.len() != 0 {
      return None;
    }
    let text = route.text(parts, body)?;
    let input;
    let text = if route.stack.is_some() {
      input = route.stack_input(parts, peer)?;
      &input
    } else {
      text
    };
    match self.json_frame(text) {
      Ok(Some(frame)) => crate::snapshot::expand(frame)
        .and_then(|frame| self.native.json_parts(frame))
        .map(|(head, body)| Response::from_parts(head, Full::new(body))),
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
    // A stock logger commits only after Node drains nextTick. Missing frame resumes the real request.
    let mut kind = sys::ValueType::napi_undefined;
    check(sys::napi_typeof(env, out, &mut kind))?;
    if kind == sys::ValueType::napi_object {
      let mut frame = ptr::null_mut();
      check(sys::napi_get_named_property(env, out, c"frame".as_ptr(), &mut frame))?;
      out = frame;
    }
    Option::<String>::from_napi_value(env, out)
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

  // The GET twin of json_body for the compact stack route. It applies JsonRoute::text and
  // stack_input to the raw head. Only headers that cannot change the reply may appear.
  pub(super) fn stack_get(&self, data: &[u8], peer: std::net::SocketAddr) -> Option<String> {
    const FIELDS: [&str; 4] = ["cookie", "referer", "referrer", "user-agent"];
    const PASSIVE: [&str; 5] = ["host", "accept", "accept-encoding", "accept-language", "origin"];
    let route = self.native.json.as_ref()?;
    if route.stack.is_none() || self.bypass_tier0.get() || self.native.lowered.len() != 0 || data.len() > 8192 {
      return None;
    }
    let mut headers = [httparse::EMPTY_HEADER; 24];
    let mut req = httparse::Request::new(&mut headers);
    let httparse::Status::Complete(end) = req.parse(data).ok()? else {
      return None;
    };
    // Hyper's Uri parses an origin-form target with PathAndQuery, which alone also accepts
    // `#x` and `?x`. A pipelined request stays with hyper.
    let target = req.path.filter(|p| p.starts_with('/'))?;
    let uri: hyper::http::uri::PathAndQuery = target.parse().ok()?;
    if end != data.len() || req.method? != "GET" || req.version != Some(1) || !uri.path().starts_with(route.prefix()) {
      return None;
    }
    let mut fields = [None; 4];
    for h in req.headers.iter() {
      // HeaderValue::to_str accepts visible ASCII and tabs. stack_input also rejects quotes and tabs.
      let value = std::str::from_utf8(h.value).ok()?;
      if !value.bytes().all(|b| (32..127).contains(&b)) || value.contains(['"', '\\']) {
        return None;
      }
      match FIELDS.iter().position(|k| h.name.eq_ignore_ascii_case(k)) {
        Some(i) if fields[i].replace(value).is_some() => return None,
        Some(_) => {}
        None if !PASSIVE.iter().any(|k| h.name.eq_ignore_ascii_case(k)) => return None,
        None => {}
      }
    }
    let [cookie, referer, referrer, agent] = fields.map(Option::unwrap_or_default);
    let referer = if referer.is_empty() { referrer } else { referer };
    crate::server::stack_text(uri.as_str(), peer, cookie, referer, agent)
  }

  // The same head as the hyper reply: json_parts' headers, then the Date hyper adds.
  fn stack_wire(&self, frame: String) -> Option<Vec<u8>> {
    use std::io::Write;
    let route = self.native.json.as_ref()?;
    let cors = matches!(self.native.stages.first(), Some(crate::native::Stage::Cors(_)));
    if let (Some(fields), false) = (route.head.as_deref(), cors) {
      return plain_wire(fields, &frame);
    }
    let (head, body) = self.native.json_parts(frame)?;
    let mut out = Vec::with_capacity(body.len() + 1024);
    write!(out, "HTTP/1.1 {}\r\n", head.status).unwrap();
    for (name, value) in &head.headers {
      out.extend_from_slice(name.as_str().as_bytes());
      out.extend_from_slice(b": ");
      out.extend_from_slice(value.as_bytes());
      out.extend_from_slice(b"\r\n");
    }
    write!(
      out,
      "date: {}\r\n\r\n",
      httpdate::HttpDate::from(std::time::SystemTime::now())
    )
    .unwrap();
    out.extend_from_slice(&body);
    Some(out)
  }

  pub(super) fn json_wire(&self, text: &str) -> Option<Vec<u8>> {
    use std::fmt::Write;
    let frame = match self.json_frame(text).and_then(|f| {
      f.map(|f| crate::snapshot::expand(f).ok_or_else(|| Error::from_reason("snapshot")))
        .transpose()
    }) {
      Ok(frame) => frame?,
      Err(_) => return Some(INTERNAL_ERROR.to_vec()),
    };
    if self.native.json.as_ref().is_some_and(|r| r.stack.is_some()) {
      return self.stack_wire(frame).or_else(|| Some(INTERNAL_ERROR.to_vec()));
    }
    let (code, body) = frame.split_at(3);
    let status = StatusCode::from_bytes(code.as_bytes()).unwrap();
    let mut out = String::with_capacity(body.len() + 256);
    write!(out, "HTTP/1.1 {status}\r\nx-powered-by: Express\r\n").unwrap();
    if self.tier0.cors.is_some() {
      out.push_str("access-control-allow-origin: *\r\n");
    }
    out.push_str("content-type: application/json; charset=utf-8\r\ncontent-length: ");
    write!(out, "{}\r\netag: ", body.len()).unwrap();
    crate::etag::append(&mut out, body.as_bytes(), true);
    let date = httpdate::HttpDate::from(std::time::SystemTime::now());
    write!(out, "\r\ndate: {date}\r\n\r\n").unwrap();
    out.push_str(body);
    Some(out.into_bytes())
  }
}

// json_parts' order for a plain head: the stack fields, then content-type, content-length and etag.
fn plain_wire(fields: &str, frame: &str) -> Option<Vec<u8>> {
  use std::fmt::Write;
  let (code, body) = frame.split_at_checked(3)?;
  let status = StatusCode::from_bytes(code.as_bytes()).ok()?;
  let mut out = String::with_capacity(body.len() + fields.len() + 256);
  write!(out, "HTTP/1.1 {status}\r\n{fields}").unwrap();
  write!(
    out,
    "content-type: application/json; charset=utf-8\r\ncontent-length: {}\r\netag: ",
    body.len()
  )
  .unwrap();
  crate::etag::append(&mut out, body.as_bytes(), true);
  let date = httpdate::HttpDate::from(std::time::SystemTime::now());
  write!(out, "\r\ndate: {date}\r\n\r\n{body}").unwrap();
  Some(out.into_bytes())
}

const INTERNAL_ERROR: &[u8] = b"HTTP/1.1 500 Internal Server Error\r\ncontent-length: 0\r\n\r\n";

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
