use std::{
  collections::HashMap,
  net::SocketAddr,
  sync::{
    atomic::{AtomicU64, Ordering},
    Arc, Mutex,
  },
};

use hyper::{
  body::{Body, Bytes, Incoming},
  header::{HeaderName, HeaderValue},
  http::request::Parts,
};
use napi::{
  bindgen_prelude::*,
  sys,
  threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode},
};
use napi_derive::napi;
use tokio::sync::oneshot;

use crate::panic;
use crate::stream;
use crate::upload::{BodySink, Upload};

// Weak: a single shared abort notifier per server must not keep the Node process alive.
pub(crate) type AbortNotify = ThreadsafeFunction<u32, (), u32, Status, false, true>;

/// Shared between the JS-owned request and the server's per-request future.
#[derive(Default)]
pub struct AbortSlot {
  gone: bool,
  /// The request future ended: a later subscription would never fire, so it is not stored.
  done: bool,
  /// A body upload was spawned and has not read the whole body off the connection: unread bytes may sit in the socket.
  body_open: bool,
  watch_id: Option<u32>,
  notify: Option<Arc<AbortNotify>>,
}

impl AbortSlot {
  pub fn new(notify: Option<Arc<AbortNotify>>) -> Self {
    Self {
      notify,
      ..Self::default()
    }
  }

  /// Marks the request body as read off the connection (or no longer owed by the client).
  pub fn set_body_open(slot: &Mutex<AbortSlot>, open: bool) {
    panic::lock(slot).body_open = open;
  }

  /// The reply is going out while the client may still be sending the body.
  pub fn body_open(slot: &Mutex<AbortSlot>) -> bool {
    panic::lock(slot).body_open
  }

  /// The client is gone: mark it and notify the JS watcher once.
  pub fn fire(slot: &Mutex<AbortSlot>) {
    let mut slot = panic::lock(slot);
    slot.gone = true;
    if let (Some(id), Some(notify)) = (slot.watch_id.take(), slot.notify.take()) {
      notify.call(id, ThreadsafeFunctionCallMode::NonBlocking);
    }
  }
}

/// Dropped with the per-request future. Still armed means the client left before the reply.
pub struct AbortGuard {
  pub slot: Arc<Mutex<AbortSlot>>,
  pub armed: bool,
  /// Keeps the connection's request count up while the response (or its stream) lives.
  pub _active: crate::conn::Active,
}

impl AbortSlot {
  /// The request future ended. Clear the watcher id and shared notify handle so no future abort
  /// can fire and the server's abort TSFN is not retained by finished Request handles.
  pub fn finish(slot: &Mutex<AbortSlot>) {
    let mut slot = panic::lock(slot);
    slot.done = true;
    slot.watch_id = None;
    slot.notify = None;
  }
}

impl Drop for AbortGuard {
  /// Runs when the request future ends. Still armed means the client left before the reply.
  fn drop(&mut self) {
    if self.armed {
      AbortSlot::fire(&self.slot);
    }
    AbortSlot::finish(&self.slot);
  }
}

/// Body reads that streamed chunk by chunk (test probe: buffered bodies do not count).
pub static BODY_STREAMS: AtomicU64 = AtomicU64::new(0);

#[napi(catch_unwind)]
pub fn body_stream_count() -> i64 {
  BODY_STREAMS.load(Ordering::Relaxed) as i64
}

/// Abort subscriptions (RX-07 AC-4: 0 when nobody listens for close/aborted).
pub static ABORT_WATCHES: AtomicU64 = AtomicU64::new(0);
/// Request handles alive on the Rust side (RX-07 AC-5: back to 0 after aborts).
pub static LIVE_REQUESTS: AtomicU64 = AtomicU64::new(0);

#[napi(catch_unwind)]
pub fn abort_watch_count() -> i64 {
  ABORT_WATCHES.load(Ordering::Relaxed) as i64
}

#[napi(catch_unwind)]
pub fn live_request_count() -> i64 {
  LIVE_REQUESTS.load(Ordering::Relaxed) as i64
}

/// Counts header materializations across the FFI (RX-02 AC-5).
pub static HEADER_FFI_CALLS: AtomicU64 = AtomicU64::new(0);

pub enum Outcome {
  Reply(Reply),
  /// Three status digits and the freshly serialized JSON, owned by the worker.
  Json(crate::snapshot::Frame),
  /// RX-08: the head now (its `body` is empty), the body as JS writes it.
  Stream(Reply, stream::Receiver),
  /// `socket.destroy()`: reset the connection, send nothing.
  Destroy,
  /// RX-18: JS took the connection over for an `upgrade` event.
  Upgrade(crate::upgrade::Taken),
}

/// The request body: a stream left for JS, or bytes Rust already read in full.
pub struct RequestBody {
  pub stream: Option<Incoming>,
  /// Frames already read off `stream` (libuv lane); empty on the Tokio lane.
  pub prefix: Vec<Bytes>,
  pub buffered: Option<Bytes>,
  pub deadline: Option<crate::conn::Deadline>,
}

impl RequestBody {
  #[cfg(unix)]
  pub fn empty() -> Self {
    Self {
      stream: None,
      prefix: Vec::new(),
      buffered: None,
      deadline: None,
    }
  }
}

pub struct Reply {
  pub status: u16,
  /// `name:value\n` lines. Header names cannot hold `:`, values cannot hold `\n`.
  pub headers: String,
  pub fields: Option<crate::replies::Fields>,
  pub body: Bytes,
  /// The JS `compression()` layer ran for this request: Rust compresses the reply.
  pub compress: bool,
  /// RX-29: 0 = none, 1 = Rust adds the weak default ETag over `body`, 2 = the strong one.
  pub etag: u8,
}

/// Owned copy of hyper's head. A live `Parts` pins the connection's 8 KiB `read_buf` (the uri and every header
/// value are slices of it) until the JS handle is finalized, so hyper allocates a new buffer per request.
/// `RequestParts::owned` copies on the thread that parsed the head: hyper reuses its buffer and the
/// `HeaderMap` bucket table is freed.
struct RequestParts {
  method: hyper::Method,
  uri: hyper::Uri,
  version: hyper::Version,
  headers: Box<[(HeaderName, HeaderValue)]>,
  /// RX-27: the `name_bits(name)` are set for every request header. JS skips the header call for an unset bit.
  bloom: u64,
}

/// The two bloom bits of a lower-case name: FNV-1a, low and high 6 bits. `lib/request.js` (`nameHash`) matches.
pub(crate) fn name_bits(name: &str) -> u64 {
  let h = name
    .bytes()
    .fold(0x811c_9dc5_u32, |h, b| (h ^ u32::from(b)).wrapping_mul(0x0100_0193));
  1 << (h & 63) | 1 << (h >> 26)
}

fn join_header_values<'a>(name: &str, mut values: impl Iterator<Item = &'a HeaderValue>) -> Option<String> {
  let first = String::from_utf8_lossy(values.next()?.as_bytes()).into_owned();
  let sep = if name.eq_ignore_ascii_case("cookie") {
    "; "
  } else {
    ", "
  };
  Some(values.fold(first, |mut acc, v| {
    acc.push_str(sep);
    acc.push_str(&String::from_utf8_lossy(v.as_bytes()));
    acc
  }))
}

fn collect_headers<'a>(
  len: usize,
  extra_host: Option<&hyper::http::uri::Authority>,
  iter: impl Iterator<Item = (&'a HeaderName, &'a HeaderValue)>,
) -> Vec<String> {
  let mut out = Vec::with_capacity((len + usize::from(extra_host.is_some())) * 2);
  if let Some(auth) = extra_host {
    out.push("host".to_owned());
    out.push(auth.as_str().to_owned());
  }
  for (k, v) in iter {
    out.push(k.as_str().to_owned());
    out.push(String::from_utf8_lossy(v.as_bytes()).into_owned());
  }
  out
}

pub(crate) fn is_utf8_json<'a>(headers: impl Iterator<Item = (&'a HeaderName, &'a HeaderValue)>) -> bool {
  let (mut types, mut json, mut encodings, mut encoded) = (0, false, 0, false);
  for (k, v) in headers {
    match k.as_str() {
      "content-type" => {
        types += 1;
        let t = || v.as_bytes().iter().filter(|b| **b != b' ').map(u8::to_ascii_lowercase);
        json = t().eq(b"application/json".iter().copied()) || t().eq(b"application/json;charset=utf-8".iter().copied());
      }
      "content-encoding" => {
        encodings += 1;
        encoded = !v.as_bytes().eq_ignore_ascii_case(b"identity");
      }
      _ => {}
    }
  }
  json && types == 1 && encodings <= 1 && !encoded
}

impl RequestParts {
  fn owned(parts: Parts) -> Self {
    let uri = hyper::Uri::from_maybe_shared(Bytes::from(parts.uri.to_string().into_bytes())).unwrap_or(parts.uri);
    let mut headers = Vec::with_capacity(parts.headers.len());
    let mut last_name: Option<HeaderName> = None;
    let mut bloom = 0_u64;
    for (maybe_name, v) in parts.headers {
      let Some(name) = maybe_name.or_else(|| last_name.clone()) else {
        continue;
      };
      last_name = Some(name.clone());
      bloom |= name_bits(name.as_str());
      let sensitive = v.is_sensitive();
      let owned = match HeaderValue::from_bytes(v.as_bytes()) {
        Ok(mut hv) => {
          hv.set_sensitive(sensitive);
          hv
        }
        Err(_) => v,
      };
      headers.push((name, owned));
    }
    if parts.version == hyper::Version::HTTP_2 {
      bloom |= name_bits("host"); // an h2 request answers `host` from the :authority
    }
    Self {
      method: parts.method,
      uri,
      version: parts.version,
      headers: headers.into_boxed_slice(),
      bloom,
    }
  }

  fn has_host(&self) -> bool {
    self.headers.iter().any(|(k, _)| k == hyper::header::HOST)
  }

  fn header(&self, name: &str) -> Option<String> {
    let values = self
      .headers
      .iter()
      .filter(|(k, _)| k.as_str().eq_ignore_ascii_case(name))
      .map(|(_, v)| v);
    join_header_values(name, values).or_else(|| {
      (self.version == hyper::Version::HTTP_2 && name.eq_ignore_ascii_case("host"))
        .then(|| self.uri.authority().map(|a| a.as_str().to_owned()))
        .flatten()
    })
  }

  /// A plain `application/json` request, as body-parser's default `type` reads it: the type lower-cased with spaces
  /// removed is `application/json` or `application/json;charset=utf-8`, and the body is not content-encoded.
  /// No allocation. A repeated `content-type` or `content-encoding` line answers false (JS joins repeats).
  fn is_utf8_json(&self) -> bool {
    is_utf8_json(self.headers.iter().map(|(k, v)| (k, v)))
  }
  fn has_header(&self, name: &str) -> bool {
    self.headers.iter().any(|(k, _)| k.as_str() == name)
  }

  fn headers(&self) -> Vec<String> {
    let extra_host = (self.version == hyper::Version::HTTP_2 && !self.has_host())
      .then(|| self.uri.authority())
      .flatten();
    collect_headers(self.headers.len(), extra_host, self.headers.iter().map(|(k, v)| (k, v)))
  }
}

/// RX-27: values per request in the arguments of the JS dispatch: the handle, the head word, the url, the header bloom
/// (low, high). The libuv lane passes them as call arguments, the Tokio lane as a flat array of this stride.
pub(crate) const DISPATCH_STRIDE: usize = 5;

/// `method_code` for a method JS reads through the `method` getter instead.
pub(crate) const METHOD_OTHER: u32 = 255;
/// Bit 8 of the head word: Rust already buffered the request body. Bits 9-10: the HTTP version (see `head_word`).
/// Bit 11: the request carries `if-none-match` or `if-modified-since`, so it may be fresh (`Request::conditional`).
const HAS_BODY: u32 = 1 << 8;
const HAS_VALIDATOR: u32 = 1 << 11;

/// Opaque request handle. Fields cross into JS only when JS asks for them.
#[napi]
pub struct Request {
  pub(crate) json_route: bool,
  pub(crate) stack_input: Option<String>,
  parts: RequestParts,
  params: Vec<(String, String)>,
  reply: Option<oneshot::Sender<Outcome>>,
  /// None: no body left (or none at all).
  body: Option<Upload>,
  /// Body Rust already read in full (RX-03 body stages).
  prebuffered: Option<Bytes>,
  peer: SocketAddr,
  abort: Arc<Mutex<AbortSlot>>,
  native_miss: u32,
  encrypted: bool,
  stream: Option<stream::Sender>,
}

impl Drop for Request {
  fn drop(&mut self) {
    LIVE_REQUESTS.fetch_sub(1, Ordering::Relaxed);
    self.drop_body();
  }
}

impl Request {
  pub(crate) fn json_text(&mut self) -> Result<String> {
    if let Some(text) = self.stack_input.take() {
      return Ok(text);
    }
    if self.parts.method == hyper::Method::GET {
      return Ok(self.url_str().to_owned());
    }
    self
      .prebuffered
      .as_deref()
      .and_then(|b| std::str::from_utf8(b).ok())
      .map(str::to_owned)
      .ok_or_else(|| Error::from_reason("invalid buffered JSON"))
  }

  pub(crate) fn send_json(mut self, frame: crate::snapshot::Frame) {
    self.drop_body();
    if let Some(tx) = self.reply.take() {
      let _ = tx.send(Outcome::Json(frame));
    }
  }

  pub(crate) fn send_reply(
    &mut self,
    status: u32,
    headers: String,
    body: Either<String, &[u8]>,
    compress: bool,
    etag: u8,
    fields: Option<crate::replies::Fields>,
  ) -> Option<bool> {
    let tx = self.reply.take()?;
    let body = match body {
      Either::A(s) => Bytes::from(s),
      Either::B(b) => Bytes::copy_from_slice(b),
    };
    // Drop an unread body first so hyper closes instead of stalling keep-alive (RFC 9112 9.6).
    self.drop_body();
    Some(
      tx.send(Outcome::Reply(Reply {
        status: status as u16,
        headers,
        fields,
        body,
        compress,
        etag,
      }))
      .is_ok(),
    )
  }

  /// Lets hyper discard the unread body, also when a `read_body` task holds it.
  fn drop_body(&mut self) {
    self.body = None;
  }

  /// RX-19: the body for a Rust reader, once: the bytes Rust already read, then the stream.
  pub(crate) fn take_body_source(&mut self) -> (Option<Bytes>, Option<Upload>) {
    (self.prebuffered.take(), self.body.take())
  }

  pub fn new(
    parts: Parts,
    body: RequestBody,
    peer: SocketAddr,
    params: Vec<(String, String)>,
    reply: oneshot::Sender<Outcome>,
    abort: Arc<Mutex<AbortSlot>>,
    native_miss: u32,
  ) -> Self {
    LIVE_REQUESTS.fetch_add(1, Ordering::Relaxed);
    let (body, prebuffered) = match body.stream {
      Some(b) if !b.is_end_stream() => (
        Some(Upload::spawn(b, body.prefix, abort.clone(), body.deadline)),
        body.buffered,
      ),
      _ if body.buffered.is_none() && !body.prefix.is_empty() => {
        let mut p = body.prefix;
        let bytes = if p.len() == 1 { p.pop() } else { Some(p.concat().into()) };
        (None, bytes.filter(|b| !b.is_empty()))
      }
      _ => (None, body.buffered),
    };
    Self {
      json_route: false,
      stack_input: None,
      parts: RequestParts::owned(parts),
      params,
      reply: Some(reply),
      body,
      prebuffered,
      peer,
      abort,
      native_miss,
      encrypted: false,
      stream: None,
    }
  }

  /// Index into `METHODS` in `lib/request.js`; `METHOD_OTHER` for a method the table lacks.
  pub(crate) fn method_code(&self) -> u32 {
    use hyper::Method;
    match self.parts.method {
      Method::GET => 0,
      Method::POST => 1,
      Method::PUT => 2,
      Method::DELETE => 3,
      Method::PATCH => 4,
      Method::HEAD => 5,
      Method::OPTIONS => 6,
      _ => METHOD_OTHER,
    }
  }

  /// The header-name bloom as two int32 halves (low, high).
  pub(crate) fn header_bloom(&self) -> (i32, i32) {
    let b = self.parts.bloom;
    (b as u32 as i32, (b >> 32) as u32 as i32)
  }

  /// The first dispatch value after the handle: method code (bits 0-7), `HAS_BODY`, version (0: 1.1, 1: 1.0, 2: 2.0),
  /// `HAS_VALIDATOR`.
  fn head_word(&self) -> u32 {
    let version = match self.parts.version {
      hyper::Version::HTTP_10 => 1,
      hyper::Version::HTTP_2 => 2,
      _ => 0,
    };
    self.method_code()
      | if self.prebuffered.is_some() { HAS_BODY } else { 0 }
      | version << 9
      // One header scan on the Tokio thread instead of a napi getter call per request on the V8 thread.
      | if self.conditional() { HAS_VALIDATOR } else { 0 }
  }

  /// Converts `self` and its flat dispatch fields into JS values, in `DISPATCH_STRIDE` order. Moves the handle.
  ///
  /// # Safety
  /// `env` must be the live env of the calling V8 thread, inside a handle scope.
  pub(crate) unsafe fn into_dispatch_values(self, env: sys::napi_env) -> Result<[sys::napi_value; DISPATCH_STRIDE]> {
    let mut out = [std::ptr::null_mut(); DISPATCH_STRIDE];
    let (word, (lo, hi)) = (self.head_word(), self.header_bloom());
    let url = self.url_str();
    let ok = sys::napi_create_uint32(env, word, &mut out[1]) == sys::Status::napi_ok
      && sys::napi_create_string_utf8(env, url.as_ptr().cast(), url.len() as isize, &mut out[2])
        == sys::Status::napi_ok
      && sys::napi_create_int32(env, lo, &mut out[3]) == sys::Status::napi_ok
      && sys::napi_create_int32(env, hi, &mut out[4]) == sys::Status::napi_ok;
    if !ok {
      return Err(Error::from_reason("napi could not create the dispatch arguments"));
    }
    out[0] = <Self as ToNapiValue>::to_napi_value(env, self)?;
    Ok(out)
  }

  pub(crate) fn url_str(&self) -> &str {
    self.parts.uri.path_and_query().map_or("/", |p| p.as_str())
  }

  pub(crate) fn with_encrypted(mut self, encrypted: bool) -> Self {
    self.encrypted = encrypted;
    self
  }
}

#[napi]
impl Request {
  #[napi(getter, catch_unwind)]
  pub fn method(&self) -> &str {
    self.parts.method.as_str()
  }

  /// Path plus query, as Node's `req.url`.
  #[napi(getter, catch_unwind)]
  pub fn url(&self) -> &str {
    self.url_str()
  }

  #[napi(getter, catch_unwind)]
  pub fn path(&self) -> &str {
    self.parts.uri.path()
  }

  #[napi(getter, catch_unwind)]
  pub fn raw_query(&self) -> &str {
    self.parts.uri.query().unwrap_or("")
  }

  #[napi(getter, catch_unwind)]
  pub fn http_version(&self) -> &str {
    match self.parts.version {
      hyper::Version::HTTP_10 => "1.0",
      hyper::Version::HTTP_2 => "2.0",
      _ => "1.1",
    }
  }

  #[napi(getter, catch_unwind)]
  pub fn remote_address(&self) -> String {
    self.peer.ip().to_string()
  }

  #[napi(getter, catch_unwind)]
  pub fn remote_port(&self) -> u32 {
    self.peer.port() as u32
  }

  /// True when the request arrived over a TLS listener.
  #[napi(getter, catch_unwind)]
  pub fn encrypted(&self) -> bool {
    self.encrypted
  }

  /// The body Rust buffered before dispatch, once; None when it must be streamed.
  /// A plain copy (napi_create_buffer_copy): no finalizer for V8 to track (RX-06).
  #[napi(catch_unwind)]
  pub fn take_body<'env>(&mut self, env: &'env Env) -> Result<Option<BufferSlice<'env>>> {
    self
      .prebuffered
      .take()
      .map(|b| BufferSlice::copy_from(env, b))
      .transpose()
  }

  /// The buffered body as text, once, for `express.json()`'s default type: one FFI call in place of
  /// `header('content-type')` + `takeBody()` + `toString()`. None, with nothing consumed, when there is no buffered
  /// body, it is over `limit` bytes, it is not a plain utf-8 `application/json` body, or it is not valid utf-8.
  #[napi(catch_unwind)]
  pub fn take_json(&mut self, limit: f64) -> Option<String> {
    let body = self.prebuffered.as_ref()?;
    if body.len() as f64 > limit || !self.parts.is_utf8_json() {
      return None;
    }
    let text = std::str::from_utf8(body).ok()?.to_owned();
    self.prebuffered = None;
    Some(text)
  }

  /// True when the request carries `if-none-match` or `if-modified-since`: with neither, `req.fresh` is false and
  /// JS skips reading them one by one (RX-30).
  #[napi(getter, catch_unwind)]
  pub fn conditional(&self) -> bool {
    self.parts.has_header("if-none-match") || self.parts.has_header("if-modified-since")
  }

  /// True when the request has no body left to read.
  #[napi(getter, catch_unwind)]
  pub fn body_empty(&self) -> bool {
    self.body.is_none()
  }

  /// Streams the body into `sink` chunk by chunk, then `null` (see `upload.rs`).
  #[napi(catch_unwind)]
  pub fn read_body(&mut self, sink: BodySink) {
    match &mut self.body {
      Some(upload) => upload.start(sink),
      None => {
        sink.call(Ok(None), ThreadsafeFunctionCallMode::NonBlocking);
      }
    }
  }

  /// The JS stream wants the next body chunk.
  #[napi(catch_unwind)]
  pub fn pull_body(&self) {
    if let Some(upload) = &self.body {
      upload.pull();
    }
  }

  /// Bit i set: native static stage i confirmed this path is not a file (RX-03).
  #[napi(getter, catch_unwind)]
  pub fn native_miss(&self) -> u32 {
    self.native_miss
  }

  /// True once the client disconnected before the response was sent.
  #[napi(getter, catch_unwind)]
  pub fn client_gone(&self) -> bool {
    panic::lock(&self.abort).gone
  }

  /// Registers `id` to be notified once if the client disconnects before the reply.
  /// Returns `0` when armed, `1` if the client already left, or `2` if the request already finished.
  #[napi(catch_unwind)]
  pub fn watch_abort(&self, id: u32) -> u8 {
    ABORT_WATCHES.fetch_add(1, Ordering::Relaxed);
    let mut slot = panic::lock(&self.abort);
    if slot.gone {
      return 1;
    }
    if slot.done {
      return 2;
    }
    slot.watch_id = Some(id);
    0
  }

  /// Drops the unread body so hyper can discard it.
  #[napi(catch_unwind)]
  pub fn discard_body(&mut self) {
    self.drop_body();
  }

  #[napi(catch_unwind)]
  pub fn params(&self) -> HashMap<String, String> {
    self.params.iter().cloned().collect()
  }

  /// One header by name, repeated values joined Node style ("; " for cookie, else ", "). Not a materialization.
  #[napi(catch_unwind)]
  pub fn header(&self, name: String) -> Option<String> {
    self.parts.header(&name)
  }

  #[napi(catch_unwind, skip_typescript)]
  pub fn simple_cookies(&self) -> Option<String> {
    let mut output = String::new();
    if let Some(value) = self.parts.header("cookie") {
      crate::native::middleware::append_cookies(&mut output, &value)?;
    }
    Some(output)
  }

  /// Flat `[name, value, name, value, ...]` list, lower-case names.
  #[napi(catch_unwind)]
  pub fn headers(&self) -> Vec<String> {
    HEADER_FFI_CALLS.fetch_add(1, Ordering::Relaxed);
    self.parts.headers()
  }

  /// Sends the response. `headers` holds `name:value\n` lines (one FFI string, not one per header).
  #[napi(catch_unwind)]
  pub fn reply(
    &mut self,
    status: u32,
    headers: String,
    body: Either<String, &[u8]>,
    compress: Option<bool>,
    etag: Option<u8>,
  ) -> Result<bool> {
    self
      .send_reply(
        status,
        headers,
        body,
        compress.unwrap_or(false),
        etag.unwrap_or(0),
        None,
      )
      .ok_or_else(|| Error::from_reason("response already sent"))
  }

  /// RX-08: sends the head now; the body follows through `writeChunk` until `endStream`.
  #[napi(catch_unwind)]
  pub fn start_stream(&mut self, status: u32, headers: String, compress: Option<bool>) -> Result<bool> {
    let tx = self
      .reply
      .take()
      .ok_or_else(|| Error::from_reason("response already sent"))?;
    let (sender, receiver) = stream::channel();
    self.stream = Some(sender);
    let head = Reply {
      status: status as u16,
      headers,
      fields: None,
      body: Bytes::new(),
      compress: compress.unwrap_or(false),
      etag: 0,
    };
    Ok(tx.send(Outcome::Stream(head, receiver)).is_ok())
  }

  /// Queues a body chunk. False when the queue is full (wait for drain) or the client is gone.
  #[napi(catch_unwind)]
  pub fn write_chunk(&self, chunk: Either<String, &[u8]>) -> bool {
    let Some(stream) = &self.stream else { return false };
    stream.write(match chunk {
      Either::A(s) => Bytes::from(s),
      Either::B(b) => Bytes::copy_from_slice(b),
    })
  }

  /// Calls `cb` when the queue falls under the high-water mark again.
  #[napi(catch_unwind)]
  pub fn on_drain(&self, cb: stream::DrainFn) {
    if let Some(stream) = &self.stream {
      stream.on_drain(cb);
    }
  }

  /// Ends the streamed body after the queued chunks. False when the client left first.
  #[napi(catch_unwind)]
  pub fn end_stream(&mut self) -> bool {
    self.stream = None;
    self.drop_body();
    !panic::lock(&self.abort).gone
  }

  /// RX-18: takes the connection over for the `upgrade` event. `sink` receives the peer's bytes, one per pull.
  /// Null when the client has gone already.
  #[napi(catch_unwind)]
  pub fn upgrade(&mut self, sink: crate::upgrade::ReadSink) -> Result<Option<crate::upgrade::RawSocket>> {
    self.take_over(crate::upgrade::open_tsfn(sink))
  }

  /// RX-18, libuv lane: as `upgrade`, but `sink` is called on the loop thread by the lane itself (no thread hop).
  #[napi(catch_unwind)]
  pub fn upgrade_local(&mut self, env: Env, sink: Function<'_>) -> Result<Option<crate::upgrade::RawSocket>> {
    // The napi macro registers the method on every target, so the cfg sits inside the body.
    #[cfg(unix)]
    {
      let target = crate::uv::sink::LocalTarget::new(env, sink)?;
      self.take_over(crate::upgrade::open_local(target))
    }
    #[cfg(not(unix))]
    {
      let _ = (env, sink);
      Err(Error::from_reason("the libuv lane is unix-only"))
    }
  }

  fn take_over(
    &mut self,
    (socket, taken): (crate::upgrade::RawSocket, crate::upgrade::Taken),
  ) -> Result<Option<crate::upgrade::RawSocket>> {
    let tx = self
      .reply
      .take()
      .ok_or_else(|| Error::from_reason("response already sent"))?;
    // The upgraded connection is never reported as aborted: a later close/aborted listener must not register a watch.
    AbortSlot::finish(&self.abort);
    // None: the client left before JS ran (the connection is gone).
    Ok(tx.send(Outcome::Upgrade(taken)).is_ok().then_some(socket))
  }

  /// RX-33: answers the WebSocket handshake in Rust and takes the connection over for the native framing. Returns
  /// the connection id (its events and frames use it), or null when the client has gone already. Throws
  /// `EBADHANDSHAKE` for a request that is not a valid handshake: the reply slot stays free for a 400.
  #[napi(catch_unwind)]
  pub fn upgrade_ws(&mut self, queue: &crate::ws::WsQueue) -> Result<Option<u32>> {
    let response = crate::ws::handshake(self.parts.method == hyper::Method::GET, |n| self.parts.header(n))
      .ok_or_else(|| Error::from_reason("EBADHANDSHAKE"))?;
    let hub = queue.hub();
    let tx = self
      .reply
      .take()
      .ok_or_else(|| Error::from_reason("response already sent"))?;
    let (conn, taken) = hub.open(response);
    AbortSlot::finish(&self.abort);
    if tx.send(Outcome::Upgrade(taken)).is_err() {
      hub.forget(conn.id); // the client left before JS ran
      return Ok(None);
    }
    Ok(Some(conn.id))
  }

  /// `socket.destroy()`: abort the connection without a response.
  #[napi(catch_unwind)]
  pub fn destroy(&mut self) {
    if let Some(stream) = self.stream.take() {
      stream.abort();
    }
    self.drop_body();
    if let Some(tx) = self.reply.take() {
      let _ = tx.send(Outcome::Destroy);
    }
  }
}

#[napi(catch_unwind)]
pub fn header_ffi_calls() -> i64 {
  HEADER_FFI_CALLS.load(Ordering::Relaxed) as i64
}

#[cfg(test)]
mod tests {
  use hyper::{
    body::Bytes,
    header::{HeaderName, HeaderValue},
    Uri,
  };

  use super::{name_bits, RequestParts};

  /// Pinned against `nameHash` in `lib/request.js` (FNV-1a: host = 2952701295, cookie = 2007449791).
  #[test]
  fn name_bits_match_the_js_hash() {
    assert_eq!(name_bits("host"), 1 << 47 | 1 << 43);
    assert_eq!(name_bits("cookie"), 1 << 63 | 1 << 29);
  }

  #[test]
  fn owned_parts_release_backing_slab_and_preserve_headers() {
    let mut backing = vec![b'x'; 8192];
    let uri_slice = b"/sse?stream=1";
    let h1_slice = b"keep-alive";
    let h2_slice = b"secret-token";
    let c1_slice = b"a=1";
    let c2_slice = b"b=2";
    backing[16..16 + uri_slice.len()].copy_from_slice(uri_slice);
    backing[64..64 + h1_slice.len()].copy_from_slice(h1_slice);
    backing[128..128 + h2_slice.len()].copy_from_slice(h2_slice);
    backing[200..200 + c1_slice.len()].copy_from_slice(c1_slice);
    backing[220..220 + c2_slice.len()].copy_from_slice(c2_slice);
    let slab = Bytes::from(backing);
    let slab_start = slab.as_ptr() as usize;
    let slab_end = slab_start + slab.len();

    let (mut parts, _) = hyper::Request::new(()).into_parts();
    parts.uri = Uri::from_maybe_shared(slab.slice(16..16 + uri_slice.len())).unwrap();
    parts.headers.append(
      "x-test",
      HeaderValue::from_maybe_shared(slab.slice(64..64 + h1_slice.len())).unwrap(),
    );
    parts.headers.append(
      "x-test",
      HeaderValue::from_maybe_shared(slab.slice(128..128 + h2_slice.len())).unwrap(),
    );
    parts.headers.append(
      "cookie",
      HeaderValue::from_maybe_shared(slab.slice(200..200 + c1_slice.len())).unwrap(),
    );
    parts.headers.append(
      "cookie",
      HeaderValue::from_maybe_shared(slab.slice(220..220 + c2_slice.len())).unwrap(),
    );
    let mut sec = HeaderValue::from_maybe_shared(slab.slice(128..128 + h2_slice.len())).unwrap();
    sec.set_sensitive(true);
    parts.headers.insert(HeaderName::from_static("authorization"), sec);
    drop(slab);

    let req_parts = RequestParts::owned(parts);

    assert_eq!(
      req_parts.uri.path_and_query().map(|p| p.as_str()),
      Some("/sse?stream=1")
    );
    assert!(!(slab_start..slab_end).contains(&(req_parts.uri.path().as_ptr() as usize)));
    for (_, v) in &req_parts.headers {
      let ptr = v.as_bytes().as_ptr() as usize;
      assert!(
        !(slab_start..slab_end).contains(&ptr),
        "header value still points into slab"
      );
    }
    assert_eq!(req_parts.header("x-test").as_deref(), Some("keep-alive, secret-token"));
    assert_eq!(req_parts.header("cookie").as_deref(), Some("a=1; b=2"));
    assert_eq!(
      req_parts.headers(),
      vec![
        "x-test",
        "keep-alive",
        "x-test",
        "secret-token",
        "cookie",
        "a=1",
        "cookie",
        "b=2",
        "authorization",
        "secret-token",
      ]
    );
    let auth = req_parts
      .headers
      .iter()
      .find(|(k, _)| k.as_str() == "authorization")
      .map(|(_, v)| v)
      .unwrap();
    assert!(auth.is_sensitive());
  }

  #[test]
  fn owned_parts_keep_h2_authority_host() {
    let mut parts = hyper::Request::new(()).into_parts().0;
    parts.version = hyper::Version::HTTP_2;
    parts.uri = "https://example.test:8443/stream".parse().unwrap();
    let req_parts = RequestParts::owned(parts);
    assert_eq!(req_parts.header("host").as_deref(), Some("example.test:8443"));
    assert_eq!(req_parts.headers(), vec!["host", "example.test:8443"]);
  }
}
