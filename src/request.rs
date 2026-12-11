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
  pub body: Bytes,
  /// The JS `compression()` layer ran for this request: Rust compresses the reply.
  pub compress: bool,
}

struct CompactParts {
  method: hyper::Method,
  uri: hyper::Uri,
  version: hyper::Version,
  headers: Box<[(HeaderName, HeaderValue)]>,
}

enum RequestParts {
  Live(Parts),
  Compact(Box<CompactParts>),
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

impl RequestParts {
  fn method(&self) -> &str {
    match self {
      Self::Live(p) => p.method.as_str(),
      Self::Compact(c) => c.method.as_str(),
    }
  }

  fn uri(&self) -> &hyper::Uri {
    match self {
      Self::Live(p) => &p.uri,
      Self::Compact(c) => &c.uri,
    }
  }

  fn version(&self) -> hyper::Version {
    match self {
      Self::Live(p) => p.version,
      Self::Compact(c) => c.version,
    }
  }

  fn has_host(&self) -> bool {
    match self {
      Self::Live(p) => p.headers.contains_key(hyper::header::HOST),
      Self::Compact(c) => c.headers.iter().any(|(k, _)| k == hyper::header::HOST),
    }
  }

  fn header(&self, name: &str) -> Option<String> {
    let found = match self {
      Self::Live(p) => join_header_values(name, p.headers.get_all(name).iter()),
      Self::Compact(c) => {
        let iter = c
          .headers
          .iter()
          .filter(|(k, _)| k.as_str().eq_ignore_ascii_case(name))
          .map(|(_, v)| v);
        join_header_values(name, iter)
      }
    };
    found.or_else(|| {
      (self.version() == hyper::Version::HTTP_2 && name.eq_ignore_ascii_case("host"))
        .then(|| self.uri().authority().map(|a| a.as_str().to_owned()))
        .flatten()
    })
  }

  fn headers(&self) -> Vec<String> {
    let extra_host = (self.version() == hyper::Version::HTTP_2 && !self.has_host())
      .then(|| self.uri().authority())
      .flatten();
    match self {
      Self::Live(p) => collect_headers(p.headers.len(), extra_host, p.headers.iter()),
      Self::Compact(c) => collect_headers(c.headers.len(), extra_host, c.headers.iter().map(|(k, v)| (k, v))),
    }
  }

  /// Moves `uri` and headers into compact owned storage so long-lived streams release hyper's
  /// 8 KiB `read_buf` slice and `HeaderMap` bucket table.
  fn compact(&mut self) {
    if !matches!(self, Self::Live(_)) {
      return;
    }
    let placeholder = hyper::Request::new(()).into_parts().0;
    let Self::Live(parts) = std::mem::replace(self, Self::Live(placeholder)) else {
      return;
    };
    let uri = hyper::Uri::from_maybe_shared(Bytes::from(parts.uri.to_string().into_bytes())).unwrap_or(parts.uri);
    let mut headers = Vec::with_capacity(parts.headers.len());
    let mut last_name: Option<HeaderName> = None;
    for (maybe_name, v) in parts.headers {
      let Some(name) = maybe_name.or_else(|| last_name.clone()) else {
        continue;
      };
      last_name = Some(name.clone());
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
    *self = Self::Compact(Box::new(CompactParts {
      method: parts.method,
      uri,
      version: parts.version,
      headers: headers.into_boxed_slice(),
    }));
  }
}

/// Opaque request handle. Fields cross into JS only when JS asks for them.
#[napi]
pub struct Request {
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
  /// Lets hyper discard the unread body, also when a `read_body` task holds it.
  fn drop_body(&mut self) {
    self.body = None;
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
      parts: RequestParts::Live(parts),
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

  pub(crate) fn with_encrypted(mut self, encrypted: bool) -> Self {
    self.encrypted = encrypted;
    self
  }
}

#[napi]
impl Request {
  #[napi(getter, catch_unwind)]
  pub fn method(&self) -> &str {
    self.parts.method()
  }

  /// Path plus query, as Node's `req.url`.
  #[napi(getter, catch_unwind)]
  pub fn url(&self) -> &str {
    self.parts.uri().path_and_query().map_or("/", |p| p.as_str())
  }

  #[napi(getter, catch_unwind)]
  pub fn path(&self) -> &str {
    self.parts.uri().path()
  }

  #[napi(getter, catch_unwind)]
  pub fn raw_query(&self) -> &str {
    self.parts.uri().query().unwrap_or("")
  }

  #[napi(getter, catch_unwind)]
  pub fn http_version(&self) -> &str {
    match self.parts.version() {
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
  ) -> Result<bool> {
    let tx = self
      .reply
      .take()
      .ok_or_else(|| Error::from_reason("response already sent"))?;
    let body = match body {
      Either::A(s) => Bytes::from(s),
      Either::B(b) => Bytes::copy_from_slice(b),
    };
    // Drop an unread body first so hyper closes instead of stalling keep-alive (RFC 9112 9.6).
    self.drop_body();
    let sent = tx.send(Outcome::Reply(Reply {
      status: status as u16,
      headers,
      body,
      compress: compress.unwrap_or(false),
    }));
    Ok(sent.is_ok())
  }

  /// RX-08: sends the head now; the body follows through `writeChunk` until `endStream`.
  #[napi(catch_unwind)]
  pub fn start_stream(&mut self, status: u32, headers: String, compress: Option<bool>) -> Result<bool> {
    let tx = self
      .reply
      .take()
      .ok_or_else(|| Error::from_reason("response already sent"))?;
    self.parts.compact();
    let (sender, receiver) = stream::channel();
    self.stream = Some(sender);
    let head = Reply {
      status: status as u16,
      headers,
      body: Bytes::new(),
      compress: compress.unwrap_or(false),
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
    let tx = self
      .reply
      .take()
      .ok_or_else(|| Error::from_reason("response already sent"))?;
    let (socket, taken) = crate::upgrade::open(sink);
    // The upgraded connection is never reported as aborted: a later close/aborted listener must not register a watch.
    AbortSlot::finish(&self.abort);
    // Long-lived: release hyper's read buffer and header map, as a stream does.
    self.parts.compact();
    // None: the client left before JS ran (the connection is gone).
    Ok(tx.send(Outcome::Upgrade(taken)).is_ok().then_some(socket))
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

  use super::RequestParts;

  #[test]
  fn compact_parts_releases_backing_slab_and_preserves_headers() {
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

    let mut req_parts = RequestParts::Live(parts);
    req_parts.compact();
    req_parts.compact();

    assert_eq!(
      req_parts.uri().path_and_query().map(|p| p.as_str()),
      Some("/sse?stream=1")
    );
    assert!(!(slab_start..slab_end).contains(&(req_parts.uri().path().as_ptr() as usize)));
    let RequestParts::Compact(c) = &req_parts else {
      panic!("expected Compact variant");
    };
    for (_, v) in &c.headers {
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
    let auth = c
      .headers
      .iter()
      .find(|(k, _)| k.as_str() == "authorization")
      .map(|(_, v)| v)
      .unwrap();
    assert!(auth.is_sensitive());
  }

  #[test]
  fn compact_preserves_h2_authority_host() {
    let mut parts = hyper::Request::new(()).into_parts().0;
    parts.version = hyper::Version::HTTP_2;
    parts.uri = "https://example.test:8443/stream".parse().unwrap();
    let mut req_parts = RequestParts::Live(parts);
    assert_eq!(req_parts.header("host").as_deref(), Some("example.test:8443"));
    assert_eq!(req_parts.headers(), vec!["host", "example.test:8443"]);

    req_parts.compact();
    assert_eq!(req_parts.header("host").as_deref(), Some("example.test:8443"));
    assert_eq!(req_parts.headers(), vec!["host", "example.test:8443"]);
  }
}
