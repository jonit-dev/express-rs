//! RX-08: a JS response that writes before `end()` streams through a byte-counted channel.
use std::{
  collections::VecDeque,
  io,
  pin::Pin,
  sync::{
    atomic::{AtomicUsize, Ordering},
    Arc, Mutex,
  },
  task::{Context, Poll, Waker},
};

use hyper::body::{Body, Bytes, Frame};
use napi::{
  threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode},
  Status,
};

use crate::{native::compress::StreamEncoder, panic, request::AbortGuard};

/// Bytes queued in Rust before `res.write()` returns false (Node's highWaterMark contract).
pub const HIGH_WATER: usize = 64 * 1024;

// Weak: a pending drain must not keep the process alive.
pub type DrainFn = ThreadsafeFunction<(), (), (), Status, false, true>;

type Chunk = io::Result<Bytes>;

#[derive(Default)]
struct Queue {
  head: Option<Chunk>,
  tail: VecDeque<Chunk>,
  tx_closed: bool,
  rx_closed: bool,
  aborted: bool,
  waker: Option<Waker>,
}

#[derive(Default)]
struct Shared {
  queued: AtomicUsize,
  drain: Mutex<Option<DrainFn>>,
  queue: Mutex<Queue>,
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

  fn push(&self, item: Chunk) -> bool {
    let waker = {
      let mut q = panic::lock(&self.queue);
      if q.rx_closed {
        return false;
      }
      if q.head.is_none() && q.tail.is_empty() {
        q.head = Some(item);
      } else {
        q.tail.push_back(item);
      }
      q.waker.take()
    };
    if let Some(w) = waker {
      w.wake();
    }
    true
  }

  fn poll_recv(&self, cx: &Context<'_>) -> Poll<Option<Chunk>> {
    let mut q = panic::lock(&self.queue);
    if q.aborted {
      return Poll::Ready(Some(Err(io::Error::new(
        io::ErrorKind::ConnectionAborted,
        "socket destroyed",
      ))));
    }
    if let Some(item) = q.head.take().or_else(|| q.tail.pop_front()) {
      return Poll::Ready(Some(item));
    }
    if q.tx_closed {
      return Poll::Ready(None);
    }
    if !q.waker.as_ref().is_some_and(|w| w.will_wake(cx.waker())) {
      q.waker = Some(cx.waker().clone());
    }
    Poll::Pending
  }

  fn abort(&self) {
    let waker = {
      let mut q = panic::lock(&self.queue);
      q.aborted = true;
      q.head = None;
      q.tail = VecDeque::new();
      q.waker.take()
    };
    if let Some(w) = waker {
      w.wake();
    }
  }

  fn poll_abort(&self, cx: &Context<'_>) -> Poll<()> {
    let mut q = panic::lock(&self.queue);
    if q.aborted {
      return Poll::Ready(());
    }
    if !q.waker.as_ref().is_some_and(|w| w.will_wake(cx.waker())) {
      q.waker = Some(cx.waker().clone());
    }
    Poll::Pending
  }

  fn is_aborted(&self) -> bool {
    panic::lock(&self.queue).aborted
  }

  fn close_tx(&self) {
    let waker = {
      let mut q = panic::lock(&self.queue);
      q.tx_closed = true;
      q.waker.take()
    };
    if let Some(w) = waker {
      w.wake();
    }
  }

  fn close_rx(&self) {
    {
      let mut q = panic::lock(&self.queue);
      q.rx_closed = true;
      q.head = None;
      q.tail = VecDeque::new();
      q.waker = None;
    }
    // Always drop `drain` after releasing `queue` to match `Sender::on_drain` lock order and break the V8↔Rust cycle.
    panic::lock(&self.drain).take();
  }

  fn is_rx_closed(&self) -> bool {
    panic::lock(&self.queue).rx_closed
  }
}

/// The JS side, held by the `Request` handle while the response streams.
pub struct Sender {
  shared: Arc<Shared>,
}

/// The receiving half, sent to the request future with the response head.
pub struct Receiver {
  shared: Arc<Shared>,
}

pub(crate) fn channel() -> (Sender, Receiver) {
  let shared = Arc::new(Shared::default());
  (Sender { shared: shared.clone() }, Receiver { shared })
}

impl Receiver {
  pub(crate) fn poll_recv(&mut self, cx: &Context<'_>) -> Poll<Option<Chunk>> {
    self.shared.poll_recv(cx)
  }

  pub(crate) async fn recv(&mut self) -> Option<Chunk> {
    std::future::poll_fn(|cx| self.poll_recv(cx)).await
  }

  pub(crate) fn is_aborted(&self) -> bool {
    self.shared.is_aborted()
  }

  pub(crate) fn poll_abort(&self, cx: &Context<'_>) -> Poll<()> {
    self.shared.poll_abort(cx)
  }

  pub(crate) async fn wait_abort(&mut self) {
    std::future::poll_fn(|cx| self.poll_abort(cx)).await;
  }

  pub(crate) fn release(&self, n: usize) {
    self.shared.release(n);
  }
}

impl Sender {
  /// Queues a chunk; nothing is dropped. False once the queue reaches the high-water mark or the
  /// client is gone (as Node's `write()`).
  pub fn write(&self, chunk: Bytes) -> bool {
    let n = chunk.len();
    let queued = self.shared.queued.fetch_add(n, Ordering::AcqRel) + n;
    if !self.shared.push(Ok(chunk)) {
      self.shared.queued.fetch_sub(n, Ordering::AcqRel);
      return false;
    }
    queued < HIGH_WATER
  }

  /// Nothing is queued: every earlier byte has left the queue (RX-18: a direct write may go ahead of the queue).
  pub fn is_idle(&self) -> bool {
    self.queued() == 0
  }

  /// Bytes queued and not yet written to the peer.
  pub fn queued(&self) -> usize {
    self.shared.queued.load(Ordering::Acquire)
  }

  /// Calls `cb` each time the queue falls under the high-water mark (at once if it already has).
  pub fn on_drain(&self, cb: DrainFn) {
    let mut slot = panic::lock(&self.shared.drain);
    if self.shared.is_rx_closed() {
      return; // the client is gone: no drain will ever come
    }
    if self.shared.queued.load(Ordering::Acquire) < HIGH_WATER {
      cb.call((), ThreadsafeFunctionCallMode::NonBlocking);
    }
    *slot = Some(cb);
  }

  /// `socket.destroy()` mid-stream: hyper resets the connection instead of ending the body.
  pub fn abort(self) {
    self.shared.abort();
  }
}

impl Drop for Sender {
  /// The drain callback holds `res`, and `res` owns this sender through `req`: drop it with the
  /// stream so the pair is not a cycle V8 cannot see (the RX-07 leak shape).
  fn drop(&mut self) {
    panic::lock(&self.shared.drain).take();
    self.shared.close_tx();
  }
}

impl Drop for Receiver {
  fn drop(&mut self) {
    self.shared.close_rx();
  }
}

/// The streamed response body. Holds the request's abort guard: the client leaving before the
/// last chunk is a disconnect, as it was before the headers went out.
pub struct ChanBody {
  rx: Receiver,
  enc: Option<Box<StreamEncoder>>,
  guard: AbortGuard,
  /// Bytes hyper still expects (a declared `Content-Length`, or 0 for a response with no body).
  /// hyper drops the body once they are sent, without polling for the end: that drop is a
  /// complete transfer, not a client that left.
  remaining: Option<u64>,
}

impl ChanBody {
  pub fn new(rx: Receiver, enc: Option<Box<StreamEncoder>>, mut guard: AbortGuard, remaining: Option<u64>) -> Self {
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

impl Body for ChanBody {
  type Data = Bytes;
  type Error = io::Error;

  fn poll_frame(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, io::Error>>> {
    let this = self.get_mut();
    loop {
      match this.rx.shared.poll_recv(cx) {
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
          let tail = this
            .enc
            .take()
            .map(|enc| StreamEncoder::finish(*enc))
            .filter(|t| !t.is_empty());
          return Poll::Ready(tail.map(|t| Ok(Frame::data(t))));
        }
      }
    }
  }
}
