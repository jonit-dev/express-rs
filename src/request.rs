use std::{
  collections::HashMap,
  net::SocketAddr,
  sync::{
    atomic::{AtomicU64, Ordering},
    Arc, Mutex,
  },
};

use http_body_util::BodyExt;
use hyper::{
  body::{Body, Bytes, Incoming},
  http::request::Parts,
};
use napi::{
  bindgen_prelude::*,
  threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode},
};
use napi_derive::napi;
use tokio::{runtime::Handle, sync::oneshot};

use crate::panic;

/// Receives `(err, chunk)`; `chunk` is `null` at the end of the body.
type BodySink = ThreadsafeFunction<Option<Buffer>>;
// Weak: a pending abort watcher must not keep the Node process alive.
type AbortFn = ThreadsafeFunction<(), (), (), Status, false, true>;

/// Shared between the JS-owned request and the server's per-request future.
#[derive(Default)]
pub struct AbortSlot {
  gone: bool,
  /// The request future ended: a later subscription would never fire, so it is not stored.
  done: bool,
  cb: Option<AbortFn>,
}

/// Dropped with the per-request future. Still armed means the client left before the reply.
pub struct AbortGuard {
  pub slot: Arc<Mutex<AbortSlot>>,
  pub armed: bool,
}

impl Drop for AbortGuard {
  /// Runs when the request future ends. The callback is always dropped here: the TSFN holds a
  /// strong ref to a JS closure over `req`, and `req` owns this slot, so keeping it would leak
  /// every watched request that finished normally (a cycle V8 cannot see).
  fn drop(&mut self) {
    let mut slot = panic::lock(&self.slot);
    slot.done = true;
    let cb = slot.cb.take();
    if self.armed {
      slot.gone = true;
      if let Some(cb) = cb {
        cb.call((), ThreadsafeFunctionCallMode::NonBlocking);
      }
    }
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
  /// `socket.destroy()`: reset the connection, send nothing.
  Destroy,
}

/// The request body: a stream left for JS, or bytes Rust already read in full.
pub struct RequestBody {
  pub stream: Option<Incoming>,
  pub buffered: Option<Bytes>,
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
  body: Option<Incoming>,
  /// Body Rust already read in full (RX-03 body stages).
  prebuffered: Option<Bytes>,
  peer: SocketAddr,
  rt: Handle,
  abort: Arc<Mutex<AbortSlot>>,
  native_miss: u32,
}

impl Drop for Request {
  fn drop(&mut self) {
    LIVE_REQUESTS.fetch_sub(1, Ordering::Relaxed);
  }
}

impl Request {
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
    Self {
      parts,
      params,
      reply: Some(reply),
      body: body.stream,
      prebuffered: body.buffered,
      peer,
      rt: Handle::current(),
      abort,
      native_miss,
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
    self.body.as_ref().is_none_or(|b| b.is_end_stream())
  }

  /// Streams the body into `sink` chunk by chunk, then `null`. Reads only when JS asks.
  // ponytail: no backpressure; a slow JS consumer buffers chunks. Add pause/resume if uploads get large.
  #[napi(catch_unwind)]
  pub fn read_body(&mut self, sink: BodySink) {
    let Some(mut body) = self.body.take() else {
      sink.call(Ok(None), ThreadsafeFunctionCallMode::NonBlocking);
      return;
    };
    BODY_STREAMS.fetch_add(1, Ordering::Relaxed);
    self.rt.spawn(async move {
      while let Some(frame) = body.frame().await {
        match frame {
          Ok(frame) => {
            if let Ok(data) = frame.into_data() {
              sink.call(Ok(Some(data.to_vec().into())), ThreadsafeFunctionCallMode::NonBlocking);
            }
          }
          Err(e) => {
            sink.call(
              Err(Error::from_reason(e.to_string())),
              ThreadsafeFunctionCallMode::NonBlocking,
            );
            return;
          }
        }
      }
      sink.call(Ok(None), ThreadsafeFunctionCallMode::NonBlocking);
    });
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

  /// Calls `cb` once if the client disconnects before the reply (at once if it already has).
  #[napi(catch_unwind)]
  pub fn on_abort(&self, cb: AbortFn) {
    ABORT_WATCHES.fetch_add(1, Ordering::Relaxed);
    let mut slot = panic::lock(&self.abort);
    if slot.gone {
      cb.call((), ThreadsafeFunctionCallMode::NonBlocking);
    } else if !slot.done {
      slot.cb = Some(cb);
    }
  }

  /// Drops the unread body so hyper can discard it.
  #[napi(catch_unwind)]
  pub fn discard_body(&mut self) {
    self.body = None;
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
  ) -> Result<()> {
    let tx = self
      .reply
      .take()
      .ok_or_else(|| Error::from_reason("response already sent"))?;
    let body = match body {
      Either::A(s) => Bytes::from(s),
      Either::B(b) => Bytes::copy_from_slice(b),
    };
    // Drop an unread body first so hyper closes instead of stalling keep-alive (RFC 9112 9.6).
    self.body = None;
    let _ = tx.send(Outcome::Reply(Reply {
      status: status as u16,
      headers,
      body,
      compress: compress.unwrap_or(false),
    }));
    Ok(())
  }

  /// `socket.destroy()`: abort the connection without a response.
  #[napi(catch_unwind)]
  pub fn destroy(&mut self) {
    self.body = None;
    if let Some(tx) = self.reply.take() {
      let _ = tx.send(Outcome::Destroy);
    }
  }
}

#[napi(catch_unwind)]
pub fn header_ffi_calls() -> i64 {
  HEADER_FFI_CALLS.load(Ordering::Relaxed) as i64
}
