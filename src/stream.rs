//! RX-08: a JS response that writes before `end()` streams through a byte-counted channel.
use std::{
  io,
  pin::Pin,
  sync::{
    atomic::{AtomicUsize, Ordering},
    Arc, Mutex,
  },
  task::{Context, Poll},
};

use hyper::body::{Body, Bytes, Frame};
use napi::{
  threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode},
  Status,
};
use tokio::sync::mpsc;

use crate::{native::compress::StreamEncoder, panic, request::AbortGuard};

/// Bytes queued in Rust before `res.write()` returns false (Node's highWaterMark contract).
pub const HIGH_WATER: usize = 64 * 1024;

// Weak: a pending drain must not keep the process alive.
pub type DrainFn = ThreadsafeFunction<(), (), (), Status, false, true>;

type Chunk = io::Result<Bytes>;

#[derive(Default)]
struct Shared {
  queued: AtomicUsize,
  drain: Mutex<Option<DrainFn>>,
}

impl Shared {
  fn release(&self, n: usize) {
    let before = self.queued.fetch_sub(n, Ordering::AcqRel);
    if before >= HIGH_WATER && before - n < HIGH_WATER {
      if let Some(cb) = panic::lock(&self.drain).as_ref() {
        cb.call((), ThreadsafeFunctionCallMode::NonBlocking);
      }
    }
  }
}

/// The JS side, held by the `Request` handle while the response streams.
pub struct Sender {
  tx: mpsc::UnboundedSender<Chunk>,
  shared: Arc<Shared>,
}

/// The receiving half, sent to the request future with the response head.
pub struct Receiver {
  rx: mpsc::UnboundedReceiver<Chunk>,
  shared: Arc<Shared>,
}

pub fn channel() -> (Sender, Receiver) {
  let (tx, rx) = mpsc::unbounded_channel();
  let shared = Arc::new(Shared::default());
  (
    Sender {
      tx,
      shared: shared.clone(),
    },
    Receiver { rx, shared },
  )
}

impl Sender {
  /// Queues a chunk; nothing is dropped. False once the queue reaches the high-water mark or the
  /// client is gone (as Node's `write()`).
  pub fn write(&self, chunk: Bytes) -> bool {
    let n = chunk.len();
    let queued = self.shared.queued.fetch_add(n, Ordering::AcqRel) + n;
    self.tx.send(Ok(chunk)).is_ok() && queued < HIGH_WATER
  }

  /// Calls `cb` each time the queue falls under the high-water mark (at once if it already has).
  pub fn on_drain(&self, cb: DrainFn) {
    if self.tx.is_closed() {
      return; // the client is gone: no drain will ever come
    }
    let mut slot = panic::lock(&self.shared.drain);
    if self.shared.queued.load(Ordering::Acquire) < HIGH_WATER {
      cb.call((), ThreadsafeFunctionCallMode::NonBlocking);
    }
    *slot = Some(cb);
  }

  /// `socket.destroy()` mid-stream: hyper resets the connection instead of ending the body.
  pub fn abort(self) {
    let _ = self.tx.send(Err(io::Error::new(
      io::ErrorKind::ConnectionAborted,
      "socket destroyed",
    )));
  }
}

impl Drop for Sender {
  /// The drain callback holds `res`, and `res` owns this sender through `req`: drop it with the
  /// stream so the pair is not a cycle V8 cannot see (the RX-07 leak shape).
  fn drop(&mut self) {
    panic::lock(&self.shared.drain).take();
  }
}

/// The streamed response body. Holds the request's abort guard: the client leaving before the
/// last chunk is a disconnect, as it was before the headers went out.
pub struct ChanBody {
  rx: Receiver,
  enc: Option<StreamEncoder>,
  guard: AbortGuard,
  /// Bytes hyper still expects (a declared `Content-Length`, or 0 for a response with no body).
  /// hyper drops the body once they are sent, without polling for the end: that drop is a
  /// complete transfer, not a client that left.
  remaining: Option<u64>,
}

impl ChanBody {
  pub fn new(rx: Receiver, enc: Option<StreamEncoder>, mut guard: AbortGuard, remaining: Option<u64>) -> Self {
    if remaining == Some(0) {
      guard.armed = false;
    }
    Self {
      rx,
      enc,
      guard,
      remaining,
    }
  }
}

impl Drop for ChanBody {
  fn drop(&mut self) {
    panic::lock(&self.rx.shared.drain).take();
  }
}

impl Body for ChanBody {
  type Data = Bytes;
  type Error = io::Error;

  fn poll_frame(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, io::Error>>> {
    let this = self.get_mut();
    loop {
      match this.rx.rx.poll_recv(cx) {
        Poll::Pending => return Poll::Pending,
        Poll::Ready(Some(Err(e))) => return Poll::Ready(Some(Err(e))),
        Poll::Ready(Some(Ok(chunk))) => {
          this.rx.shared.release(chunk.len());
          let out = match &mut this.enc {
            Some(enc) => enc.chunk(&chunk),
            None => chunk,
          };
          if !out.is_empty() {
            if let Some(left) = this.remaining.as_mut() {
              *left = left.saturating_sub(out.len() as u64);
              this.guard.armed &= *left > 0;
            }
            return Poll::Ready(Some(Ok(Frame::data(out))));
          }
        }
        Poll::Ready(None) => {
          this.guard.armed = false;
          let tail = this.enc.take().map(StreamEncoder::finish).filter(|t| !t.is_empty());
          return Poll::Ready(tail.map(|t| Ok(Frame::data(t))));
        }
      }
    }
  }
}
