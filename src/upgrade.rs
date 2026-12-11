//! RX-18: `server.on('upgrade', (req, socket, head))`. A request with `Connection: upgrade` and an `Upgrade` header
//! goes to JS on its own path. JS takes the connection over (`Request::upgrade`) and gets a `RawSocket`: bytes
//! it writes go out unframed, and the bytes the peer sends come back through a sink, one chunk per pull. `ws` and
//! `socket.io` do their own framing on the Node `Duplex` that wraps the handle (`lib/socket.js`).
//!
//! Both lanes run this module's state: the Tokio lane through `drive_tokio`, the libuv lane through `uv/conn.rs`
//! (which polls `Gate` and the write channel from libuv callbacks).
use std::{
  io,
  sync::{
    atomic::{AtomicBool, Ordering},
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

use crate::{
  conn::{Active, Tracked},
  panic,
  raw_stream::StreamHandoff,
  request::{AbortGuard, AbortNotify, AbortSlot, Outcome, Request, RequestBody},
  stream,
  upload::BodySink,
  ws::WsRead,
};

/// JS side of the read direction: `(err, chunk)`, `chunk` null at the end of the input. Weak, as the body sinks are.
pub type ReadSink = BodySink;

/// JS entry for upgrade requests (the Tokio lane; the libuv lane keeps its own reference to the same kind of function).
pub type UpgradeFn = ThreadsafeFunction<Request, (), Request, Status, false, true>;

/// Largest chunk one pull hands to JS.
pub const CHUNK: usize = 64 * 1024;

/// A request that asks to switch protocols, as Node's parser reports it (`parser.upgrade`).
pub fn is_upgrade(parts: &Parts) -> bool {
  parts.version == Version::HTTP_11
    && parts.headers.contains_key(UPGRADE)
    && parts.headers.get_all(CONNECTION).iter().any(|v| {
      v.to_str()
        .is_ok_and(|s| s.split(',').any(|t| t.trim().eq_ignore_ascii_case("upgrade")))
    })
}

/// The read credit of an upgraded socket. JS pulls one chunk at a time (`_read`), so a reader that stalls stops the
/// socket reads and TCP flow control slows the sender. Poll-based, so both lanes can wait on it.
#[derive(Default)]
pub struct Gate {
  want: AtomicBool,
  closed: AtomicBool,
  waker: Mutex<Option<Waker>>,
}

impl Gate {
  fn wake(&self) {
    let waker = panic::lock(&self.waker).take();
    if let Some(w) = waker {
      w.wake();
    }
  }

  pub fn pull(&self) {
    self.want.store(true, Ordering::Release);
    self.wake();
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
      self.want.swap(false, Ordering::AcqRel).then_some(true)
    }
  }

  /// `Ready(true)`: one chunk may go to JS. `Ready(false)`: closed. The stored waker serves one waiter.
  pub fn poll_take(&self, cx: &Context<'_>) -> Poll<bool> {
    if let Some(r) = self.check() {
      return Poll::Ready(r);
    }
    *panic::lock(&self.waker) = Some(cx.waker().clone());
    self.check().map_or(Poll::Pending, Poll::Ready) // a pull between the two checks
  }

  /// Ready once `close` was called.
  pub fn poll_closed(&self, cx: &Context<'_>) -> Poll<()> {
    if self.closed.load(Ordering::Acquire) {
      return Poll::Ready(());
    }
    *panic::lock(&self.waker) = Some(cx.waker().clone());
    if self.closed.load(Ordering::Acquire) {
      Poll::Ready(())
    } else {
      Poll::Pending
    }
  }
}

/// The read half the lane drives. Dropping it tells JS the input is over, so no end of a connection goes unreported.
pub struct Reader {
  pub gate: Arc<Gate>,
  /// None for a WebSocket route (RX-33): `ws` takes the bytes instead.
  sink: Option<ReadSink>,
  eof_sent: bool,
  failed: bool,
  ws: Option<Box<WsRead>>,
}

impl Reader {
  pub fn data(&mut self, bytes: Vec<u8>) {
    if let Some(ws) = &mut self.ws {
      return ws.data(bytes);
    }
    if let Some(sink) = &self.sink {
      sink.call(Ok(Some(Buffer::from(bytes))), ThreadsafeFunctionCallMode::NonBlocking);
    }
  }

  pub fn eof(&mut self) {
    if !self.eof_sent && !self.failed {
      self.eof_sent = true;
      match (&mut self.ws, &self.sink) {
        (Some(ws), _) => ws.lost(),
        (None, Some(sink)) => {
          sink.call(Ok(None), ThreadsafeFunctionCallMode::NonBlocking);
        }
        (None, None) => {}
      }
    }
  }

  /// `reason`: an errno name (`ECONNRESET`), or `closed` when the server ended the connection. It also follows an
  /// `eof`: the socket is half-open then, and this tells JS the connection is gone for good.
  pub fn fail(&mut self, reason: &str) {
    if !std::mem::replace(&mut self.failed, true) {
      match (&mut self.ws, &self.sink) {
        (Some(ws), _) => ws.lost(),
        (None, Some(sink)) => {
          sink.call(Err(Error::from_reason(reason)), ThreadsafeFunctionCallMode::NonBlocking);
        }
        (None, None) => {}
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

pub fn open(sink: ReadSink) -> (RawSocket, Taken) {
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
    self
      .tx
      .as_ref()
      .is_some_and(|tx| tx.write(Bytes::copy_from_slice(chunk)))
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

/// Reads one chunk ahead of JS, so a reset or an end of input is seen while JS is not pulling (it may be paused or
/// write-only). A pull hands that chunk over; no more than one chunk is held, so a slow reader still stalls the peer.
async fn read_half(mut rd: tokio::io::ReadHalf<Tracked>, mut prefix: Bytes, reader: &mut Reader) -> Result<(), ()> {
  let gate = reader.gate.clone();
  let mut buf = vec![0u8; CHUNK];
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
        Ok(n) => held = Some(buf[..n].to_vec()),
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
      reader.data(prefix.split_to(n).to_vec());
    } else if let Some(chunk) = held.take() {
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
  fn gate_hands_out_one_chunk_per_pull_and_ends_on_close() {
    let gate = Gate::default();
    let cx = Context::from_waker(Waker::noop());
    assert_eq!(gate.poll_take(&cx), Poll::Pending, "no pull, no chunk");
    gate.pull();
    gate.pull();
    assert_eq!(gate.poll_take(&cx), Poll::Ready(true));
    assert_eq!(
      gate.poll_take(&cx),
      Poll::Pending,
      "two pulls before a read still make one chunk"
    );
    assert_eq!(gate.poll_closed(&cx), Poll::Pending);
    gate.close();
    assert_eq!(gate.poll_take(&cx), Poll::Ready(false));
    assert_eq!(gate.poll_closed(&cx), Poll::Ready(()));
  }
}
