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

/// Opaque request handle. Fields cross into JS only when JS asks for them.
#[napi]
pub struct Request {
  parts: Parts,
  params: Vec<(String, String)>,
  reply: Option<oneshot::Sender<Outcome>>,
  /// None: no body left (or none at all).
  body: Option<Upload>,
  /// Body Rust already read in full (RX-03 body stages).
  prebuffered: Option<Bytes>,
  peer: SocketAddr,
  abort: Arc<Mutex<AbortSlot>>,
  native_miss: u32,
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
      parts,
      params,
      reply: Some(reply),
      body,
      prebuffered,
      peer,
      abort,
      native_miss,
      stream: None,
    }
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
    self.parts.uri.path_and_query().map_or("/", |p| p.as_str())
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
    let mut values = self.parts.headers.get_all(name.as_str()).iter();
    let first = String::from_utf8_lossy(values.next()?.as_bytes()).into_owned();
    let sep = if name == "cookie" { "; " } else { ", " };
    Some(values.fold(first, |mut acc, v| {
      acc.push_str(sep);
      acc.push_str(&String::from_utf8_lossy(v.as_bytes()));
      acc
    }))
  }

  /// Flat `[name, value, name, value, ...]` list, lower-case names.
  #[napi(catch_unwind)]
  pub fn headers(&self) -> Vec<String> {
    HEADER_FFI_CALLS.fetch_add(1, Ordering::Relaxed);
    let mut out = Vec::with_capacity(self.parts.headers.len() * 2);
    for (k, v) in &self.parts.headers {
      out.push(k.as_str().to_owned());
      out.push(String::from_utf8_lossy(v.as_bytes()).into_owned());
    }
    out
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
