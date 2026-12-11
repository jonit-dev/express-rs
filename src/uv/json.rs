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
    let text = route.text(parts, body)?;
    let env = self.env;
    // SAFETY: same loop thread and live async context as Server::call. No JS values escape the scope.
    let result = unsafe {
      let mut scope = ptr::null_mut();
      check(sys::napi_open_handle_scope(env, &mut scope)).ok()?;
      let result = self.call_json(text);
      sys::napi_close_handle_scope(env, scope);
      result
    };
    match result {
      Ok(Some(frame)) => self.json_response(frame),
      Ok(None) => None,
      Err(_) => Some(plain(StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error")),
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
    check(sys::napi_make_callback(env, self.ctx, recv, func, 1, &arg, &mut out))?;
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
}
