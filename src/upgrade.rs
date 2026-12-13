//! RX-18: `server.on('upgrade', (req, socket, head))`. A request with `Connection: upgrade` and an `Upgrade` header
//! goes to JS on its own path. JS takes the connection over (`Request::upgrade`) and gets a `RawSocket`: bytes
//! it writes go out unframed, and the bytes the peer sends come back through a sink, one chunk per pull. `ws` and
//! `socket.io` do their own framing on the Node `Duplex` that wraps the handle (`lib/socket.js`).
//!
//! Both lanes run this module's state: the Tokio lane through `drive_tokio`, the libuv lane through `uv/conn.rs`
//! (which polls `Gate` and the write channel from libuv callbacks).
use std::{
  collections::VecDeque,
  io,
  sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    Arc, Mutex,
  },
  task::{Context, Poll, Waker},
};

use hyper::{
  body::Bytes,
  header::{CONNECTION, UPGRADE},
  http::request::Parts,
  Version,
};
use napi::{
  bindgen_prelude::{Buffer, Error},
  threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode},
  Status,
};
use napi_derive::napi;
use tokio::{
  io::{AsyncReadExt, AsyncWriteExt},
  sync::{oneshot, watch},
};

#[cfg(unix)]
use crate::uv::sink::LocalTarget;
use crate::{
  conn::{Active, Tracked},
  panic,
  raw_stream::StreamHandoff,
  request::{AbortGuard, AbortNotify, AbortSlot, Outcome, Request, RequestBody},
  stream,
  ws::WsRead,
};

/// JS side of the read direction: `(err, n)`: `n` bytes of input wait in the socket's inbox (`RawSocket::read_into`
/// copies them into a pooled `Buffer`, which is cheaper than a fresh one made by Rust per message), `n` null at the
/// end of the input. Weak, as the body sinks are.
pub type ReadSink = ThreadsafeFunction<Option<u32>, (), Option<u32>, Status, true, true>;

/// JS entry for upgrade requests (the Tokio lane; the libuv lane keeps its own reference to the same kind of function).
pub type UpgradeFn = ThreadsafeFunction<Request, (), Request, Status, false, true>;

/// Largest chunk one read hands to JS.
pub const CHUNK: usize = 64 * 1024;

/// Bytes a connection's read buffer starts at; it grows to `CHUNK` on the first read that fills it.
const READ_START: usize = 8 * 1024;

/// Bytes a pull lets through before Rust waits for the next one (the read credit).
pub const WINDOW: usize = 64 * 1024;

/// A request that asks to switch protocols, as Node's parser reports it (`parser.upgrade`).
pub fn is_upgrade(parts: &Parts) -> bool {
  parts.version == Version::HTTP_11
    && parts.headers.contains_key(UPGRADE)
    && parts.headers.get_all(CONNECTION).iter().any(|v| {
      v.to_str()
        .is_ok_and(|s| s.split(',').any(|t| t.trim().eq_ignore_ascii_case("upgrade")))
    })
}

/// The read credit of an upgraded socket. A pull gives `WINDOW` bytes of credit and every chunk spends its size, so a
/// stream of small messages costs one pull per window, not one per message. A reader that stalls stops the socket
/// reads when the credit is gone, and TCP flow control slows the sender. Poll-based, so both lanes can wait on it.
#[derive(Default)]
pub struct Gate {
  credit: AtomicUsize,
  closed: AtomicBool,
  waker: Mutex<Option<Waker>>,
  /// The lane's way to write from the V8 thread (RX-18). Empty until the lane installs it.
  pub direct: DirectSlot,
  /// Input the read half has queued for JS, oldest first. JS takes a chunk when the event for it arrives.
  inbox: Mutex<VecDeque<Vec<u8>>>,
}

impl Gate {
  fn wake(&self) {
    let waker = panic::lock(&self.waker).take();
    if let Some(w) = waker {
      w.wake();
    }
  }

  /// Keeps the waker of the task that polls: a `pull` or `close` wakes it. The same task polls again and again, so
  /// the stored waker is usually still the right one.
  fn register(&self, cx: &Context<'_>) {
    let mut slot = panic::lock(&self.waker);
    if !slot.as_ref().is_some_and(|w| w.will_wake(cx.waker())) {
      *slot = Some(cx.waker().clone());
    }
  }

  pub fn pull(&self) {
    self.credit.store(WINDOW, Ordering::Release);
    self.wake();
  }

  /// A chunk of `n` bytes went to JS.
  pub fn spend(&self, n: usize) {
    let _ = self
      .credit
      .fetch_update(Ordering::AcqRel, Ordering::Acquire, |c| Some(c.saturating_sub(n)));
  }

  /// JS has no more use for the input (it destroyed the socket, or lost it).
  pub fn close(&self) {
    self.closed.store(true, Ordering::Release);
    self.wake();
  }

  pub fn is_closed(&self) -> bool {
    self.closed.load(Ordering::Acquire)
  }

  fn check(&self) -> Option<bool> {
    if self.closed.load(Ordering::Acquire) {
      Some(false)
    } else {
      (self.credit.load(Ordering::Acquire) > 0).then_some(true)
    }
  }

  /// `Ready(true)`: there is credit for a chunk (spend it with `spend`). `Ready(false)`: closed. The stored waker serves one waiter.
  pub fn poll_take(&self, cx: &Context<'_>) -> Poll<bool> {
    if let Some(r) = self.check() {
      return Poll::Ready(r);
    }
    self.register(cx);
    self.check().map_or(Poll::Pending, Poll::Ready) // a pull between the two checks
  }

  /// Ready once `close` was called.
  pub fn poll_closed(&self, cx: &Context<'_>) -> Poll<()> {
    if self.closed.load(Ordering::Acquire) {
      return Poll::Ready(());
    }
    self.register(cx);
    if self.closed.load(Ordering::Acquire) {
      Poll::Ready(())
    } else {
      Poll::Pending
    }
  }
}

/// What the read half tells JS.
pub enum Event {
  /// This many bytes wait in the inbox.
  Data(u32),
  /// The peer closed its side.
  End,
  /// The connection is over: an errno name, or `closed`.
  Fail(String),
}

/// Where the read half's events go. The Tokio lane hops to the V8 thread through a threadsafe function. The libuv
/// lane already runs there: it queues the events and its drive loop calls JS between passes (`uv/sink.rs`).
enum Sink {
  Tsfn(ReadSink),
  #[cfg(unix)]
  Local {
    target: Arc<LocalTarget>,
    pending: Vec<Event>,
  },
}

impl Sink {
  fn send(&mut self, event: Event) {
    match self {
      Self::Tsfn(sink) => {
        let item = match event {
          Event::Data(n) => Ok(Some(n)),
          Event::End => Ok(None),
          Event::Fail(reason) => Err(Error::from_reason(reason)),
        };
        sink.call(item, ThreadsafeFunctionCallMode::NonBlocking);
      }
      #[cfg(unix)]
      Self::Local { pending, .. } => pending.push(event),
    }
  }
}

/// What a direct write did.
pub enum Direct {
  /// Every byte is on its way to the peer.
  Done,
  /// The first `n` bytes are; the rest must be queued.
  Partial(usize),
  /// Nothing was written: queue it all.
  No,
}

type Writer = Box<dyn FnMut(&[u8]) -> Direct + Send>;

/// A way for `RawSocket::write` to hand bytes to the socket from the V8 thread at once, as `net.Socket` does, when
/// nothing is queued ahead of them. It saves the queue, the wake of the lane and the lane's pass over the queue for
/// each small write (an echo of a small message is one of those). The lane installs the writer and the end of the
/// connection removes it (`Reader::drop`).
#[derive(Default)]
pub struct DirectSlot {
  writer: Mutex<Option<Writer>>,
}

impl DirectSlot {
  pub fn install(&self, writer: impl FnMut(&[u8]) -> Direct + Send + 'static) {
    *panic::lock(&self.writer) = Some(Box::new(writer));
  }

  pub fn clear(&self) {
    *panic::lock(&self.writer) = None;
  }

  fn write(&self, chunk: &[u8]) -> Direct {
    panic::lock(&self.writer).as_mut().map_or(Direct::No, |w| w(chunk))
  }
}

/// The read half the lane drives. Dropping it tells JS the input is over, so no end of a connection goes unreported.
pub struct Reader {
  pub gate: Arc<Gate>,
  /// None for a WebSocket route (RX-33): `ws` takes the bytes instead.
  sink: Option<Sink>,
  eof_sent: bool,
  failed: bool,
  ws: Option<Box<WsRead>>,
}

impl Reader {
  pub fn data(&mut self, bytes: Vec<u8>) {
    if let Some(ws) = &mut self.ws {
      return ws.data(bytes);
    }
    let n = bytes.len() as u32;
    panic::lock(&self.gate.inbox).push_back(bytes);
    self.send(Event::Data(n));
  }

  pub fn eof(&mut self) {
    if !self.eof_sent && !self.failed {
      self.eof_sent = true;
      match &mut self.ws {
        Some(ws) => ws.lost(),
        None => self.send(Event::End),
      }
    }
  }

  fn send(&mut self, event: Event) {
    if let Some(sink) = &mut self.sink {
      sink.send(event);
    }
  }

  /// The libuv lane: the events queued since the last call, with the JS callback to deliver them to.
  #[cfg(unix)]
  pub fn take_events(&mut self) -> Option<crate::uv::sink::Events> {
    match &mut self.sink {
      Some(Sink::Local { target, pending }) if !pending.is_empty() => Some((target.clone(), std::mem::take(pending))),
      _ => None,
    }
  }

  /// `reason`: an errno name (`ECONNRESET`), or `closed` when the server ended the connection. It also follows an
  /// `eof`: the socket is half-open then, and this tells JS the connection is gone for good.
  pub fn fail(&mut self, reason: &str) {
    if !std::mem::replace(&mut self.failed, true) {
      match &mut self.ws {
        Some(ws) => ws.lost(),
        None => self.send(Event::Fail(reason.to_owned())),
      }
    }
  }

  pub fn fail_io(&mut self, e: &io::Error) {
    self.fail(match e.kind() {
      io::ErrorKind::ConnectionReset => "ECONNRESET",
      io::ErrorKind::BrokenPipe => "EPIPE",
      _ => "EIO",
    });
  }
}

impl Drop for Reader {
  fn drop(&mut self) {
    self.gate.direct.clear();
    self.fail("closed");
  }
}

/// What the lane takes over once JS asked for the socket.
pub struct Taken {
  pub rx: stream::Receiver,
  pub reader: Reader,
}

impl Taken {
  /// A WebSocket route's connection: the reader runs the codec and feeds the hub.
  pub fn ws(rx: stream::Receiver, gate: Arc<Gate>, read: WsRead) -> Self {
    Self {
      rx,
      reader: Reader {
        gate,
        sink: None,
        eof_sent: false,
        failed: false,
        ws: Some(Box::new(read)),
      },
    }
  }
}

/// The JS handle of an upgraded connection (`lib/socket.js` wraps it in a `Duplex`).
#[napi]
pub struct RawSocket {
  tx: Option<stream::Sender>,
  gate: Arc<Gate>,
}

pub fn open_tsfn(sink: ReadSink) -> (RawSocket, Taken) {
  open(Sink::Tsfn(sink))
}

/// The libuv lane: events for `target` are delivered by the lane's drive loop (`uv/sink.rs`).
#[cfg(unix)]
pub fn open_local(target: LocalTarget) -> (RawSocket, Taken) {
  open(Sink::Local {
    target: Arc::new(target),
    pending: Vec::new(),
  })
}

fn open(sink: Sink) -> (RawSocket, Taken) {
  let (tx, rx) = stream::channel();
  let gate = Arc::new(Gate::default());
  let reader = Reader {
    gate: gate.clone(),
    sink: Some(sink),
    eof_sent: false,
    failed: false,
    ws: None,
  };
  (RawSocket { tx: Some(tx), gate }, Taken { rx, reader })
}

#[napi]
impl RawSocket {
  /// Queues bytes for the peer. False once the queue reaches the high-water mark (wait for `onDrain`).
  #[napi(catch_unwind)]
  pub fn write(&self, chunk: &[u8]) -> bool {
    let Some(tx) = &self.tx else { return false };
    // Straight to the socket when nothing waits ahead of these bytes: order stays, and the queue is for the rest.
    let rest = if tx.is_idle() {
      match self.gate.direct.write(chunk) {
        Direct::Done => return true,
        Direct::Partial(n) => &chunk[n..],
        Direct::No => chunk,
      }
    } else {
      chunk
    };
    tx.write(Bytes::copy_from_slice(rest))
  }

  /// `write(a + b)` for the two chunks `ws` sends as a frame (a header and a payload): one write, no join in JS.
  #[napi(catch_unwind)]
  pub fn write2(&self, a: &[u8], b: &[u8]) -> bool {
    let n = a.len() + b.len();
    if n <= 1024 {
      let mut joined = [0u8; 1024];
      joined[..a.len()].copy_from_slice(a);
      joined[a.len()..n].copy_from_slice(b);
      self.write(&joined[..n])
    } else {
      self.write(&[a, b].concat())
    }
  }

  /// Copies the oldest queued chunk into `buf` (JS made it as long as the event said). Returns the bytes copied.
  #[napi(catch_unwind)]
  pub fn read_into(&self, mut buf: Buffer) -> u32 {
    let buf: &mut [u8] = buf.as_mut();
    let Some(chunk) = panic::lock(&self.gate.inbox).pop_front() else {
      return 0;
    };
    let n = chunk.len().min(buf.len());
    buf[..n].copy_from_slice(&chunk[..n]);
    n as u32
  }

  /// Calls `cb` when the write queue falls under the high-water mark.
  #[napi(catch_unwind)]
  pub fn on_drain(&self, cb: stream::DrainFn) {
    if let Some(tx) = &self.tx {
      tx.on_drain(cb);
    }
  }

  /// The JS stream wants the next chunk of input.
  #[napi(catch_unwind)]
  pub fn pull(&self) {
    self.gate.pull();
  }

  /// `socket.end()`: the queued bytes go out, then the write side closes (FIN).
  #[napi(catch_unwind)]
  pub fn end(&mut self) {
    self.tx = None;
  }

  /// `socket.destroy()`. Bytes still queued are dropped, unless `end()` came first: then they are flushed, and the
  /// connection closes once they are out (a rejected handshake is `end(response)` then `destroy()`).
  #[napi(catch_unwind)]
  pub fn destroy(&mut self) {
    match self.tx.take() {
      Some(tx) => tx.abort(),
      None => self.gate.close(),
    }
  }
}

impl Drop for RawSocket {
  fn drop(&mut self) {
    self.gate.close();
  }
}

/// A request in flight for the upgrade path: the handle for JS, the reply slot and the abort guard.
pub fn request(
  parts: Parts,
  peer: std::net::SocketAddr,
  active: Active,
  notify: Option<Arc<AbortNotify>>,
) -> (Request, oneshot::Receiver<Outcome>, AbortGuard) {
  let (tx, rx) = oneshot::channel();
  let guard = AbortGuard {
    slot: Arc::new(Mutex::new(AbortSlot::new(notify))),
    armed: true,
    _active: active,
  };
  let body = RequestBody {
    stream: None,
    prefix: Vec::new(),
    buffered: None,
    deadline: None,
  };
  let request = Request::new(parts, body, peer, Vec::new(), tx, guard.slot.clone(), 0);
  (request, rx, guard)
}

/// JS answered: the connection becomes a raw socket (the lane takes the IO from hyper), or it is dropped, as Node
/// does for an upgrade request nobody listens to.
pub fn handoff(
  outcome: Result<Outcome, oneshot::error::RecvError>,
  mut guard: AbortGuard,
  store: impl FnOnce(StreamHandoff),
) -> io::Error {
  guard.armed = false; // the upgraded request is never reported as aborted
  match outcome {
    Ok(Outcome::Upgrade(taken)) => {
      store(StreamHandoff {
        head_bytes: Vec::new(),
        rx: taken.rx,
        guard,
        close_after: true,
        upgrade: Some(taken.reader),
      });
      io::Error::other("raw-stream-handoff")
    }
    _ => io::Error::new(io::ErrorKind::ConnectionAborted, "no upgrade listener"),
  }
}

/// The Tokio lane serves an upgraded connection: input to JS one pull at a time, JS output to the socket.
/// Ends when both directions are done, on a failure, or when `closeAllConnections()` fires.
pub async fn drive_tokio(io: Tracked, prefix: Bytes, handoff: StreamHandoff, close_all: &mut watch::Receiver<u64>) {
  let StreamHandoff { rx, upgrade, guard, .. } = handoff;
  let Some(mut reader) = upgrade else { return };
  #[cfg(unix)]
  if let Some(dup) = reader.ws.is_none().then(|| io.dup_std().ok()).flatten() {
    use std::io::Write;
    // A copy of the descriptor, closed with the reader: JS writes through it from the V8 thread (`Direct`).
    reader.gate.direct.install(move |chunk| match (&dup).write(chunk) {
      Ok(n) if n == chunk.len() => Direct::Done,
      Ok(n) => Direct::Partial(n),
      Err(_) => Direct::No,
    });
  }
  let (rd, wr) = tokio::io::split(io);
  let both = async { tokio::try_join!(read_half(rd, prefix, &mut reader), write_half(wr, rx)) };
  tokio::select! {
    biased;
    _ = close_all.changed() => {}
    _ = both => {}
  }
  // The reader drops first, once the connection is over in both directions: JS hears of it (`closed`) even after an
  // `eof`, and before the guard lets `server.close()` finish.
  drop(reader);
  drop(guard);
}

/// Reads one chunk ahead of JS, so a reset or an end of input is seen while JS has no credit (it may be paused or
/// write-only). Credit hands that chunk over; no more than one chunk is held, so a slow reader still stalls the peer.
async fn read_half(mut rd: tokio::io::ReadHalf<Tracked>, mut prefix: Bytes, reader: &mut Reader) -> Result<(), ()> {
  let gate = reader.gate.clone();
  // RX-24: idle sockets (the common WebSocket case) only ever receive a handshake and a few small frames, so a
  // connection starts with this and takes the full `CHUNK` as soon as a read fills it.
  let mut buf = vec![0u8; READ_START];
  let mut held: Option<Vec<u8>> = None;
  let mut eof = false;
  loop {
    if prefix.is_empty() && held.is_none() && !eof {
      let read = tokio::select! {
        r = rd.read(&mut buf) => r,
        () = std::future::poll_fn(|cx| gate.poll_closed(cx)) => return Ok(()),
      };
      match read {
        Ok(0) => eof = true,
        Ok(n) => {
          if n == buf.len() && buf.len() < CHUNK {
            buf.resize(CHUNK, 0);
          }
          held = Some(buf[..n].to_vec());
        }
        Err(e) => {
          reader.fail_io(&e);
          return Err(());
        }
      }
    }
    if !std::future::poll_fn(|cx| gate.poll_take(cx)).await {
      return Ok(());
    }
    if !prefix.is_empty() {
      let n = prefix.len().min(CHUNK);
      gate.spend(n);
      reader.data(prefix.split_to(n).to_vec());
    } else if let Some(chunk) = held.take() {
      gate.spend(chunk.len());
      reader.data(chunk);
    } else {
      reader.eof();
      return Ok(());
    }
  }
}

async fn write_half(mut wr: tokio::io::WriteHalf<Tracked>, mut rx: stream::Receiver) -> Result<(), ()> {
  loop {
    match rx.recv().await {
      Some(Ok(bytes)) => {
        // A peer that stopped reading must not hold `destroy()` up: the abort wins over the pending write.
        tokio::select! {
          written = wr.write_all(&bytes) => written.map_err(drop)?,
          () = rx.wait_abort() => return Err(()),
        }
        rx.release(bytes.len());
      }
      Some(Err(_)) => return Err(()),
      None => {
        let _ = wr.shutdown().await;
        return Ok(());
      }
    }
  }
}

#[cfg(test)]
mod tests {
  use std::task::{Context, Poll, Waker};

  use hyper::Request;

  use super::*;

  fn parts(version: Version, headers: &[(&str, &str)]) -> Parts {
    let mut req = Request::builder().version(version);
    for (k, v) in headers {
      req = req.header(*k, *v);
    }
    req.body(()).unwrap().into_parts().0
  }

  #[test]
  fn upgrade_needs_both_headers_and_http_11() {
    let both = [("upgrade", "websocket"), ("connection", "keep-alive, Upgrade")];
    assert!(is_upgrade(&parts(Version::HTTP_11, &both)));
    assert!(!is_upgrade(&parts(Version::HTTP_10, &both)));
    assert!(!is_upgrade(&parts(Version::HTTP_11, &[("upgrade", "websocket")])));
    assert!(!is_upgrade(&parts(Version::HTTP_11, &[("connection", "upgrade")])));
    assert!(!is_upgrade(&parts(
      Version::HTTP_11,
      &[("upgrade", "websocket"), ("connection", "keep-alive")]
    )));
  }

  #[test]
  fn gate_lets_one_window_through_per_pull_and_ends_on_close() {
    let gate = Gate::default();
    let cx = Context::from_waker(Waker::noop());
    assert_eq!(gate.poll_take(&cx), Poll::Pending, "no pull, no chunk");
    gate.pull();
    gate.pull();
    assert_eq!(gate.poll_take(&cx), Poll::Ready(true));
    gate.spend(WINDOW - 1);
    assert_eq!(gate.poll_take(&cx), Poll::Ready(true), "small chunks need no new pull");
    gate.spend(1);
    assert_eq!(
      gate.poll_take(&cx),
      Poll::Pending,
      "two pulls before a read still make one window"
    );
    assert_eq!(gate.poll_closed(&cx), Poll::Pending);
    gate.close();
    assert_eq!(gate.poll_take(&cx), Poll::Ready(false));
    assert_eq!(gate.poll_closed(&cx), Poll::Ready(()));
  }
}
