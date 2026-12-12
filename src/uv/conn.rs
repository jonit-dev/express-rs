//! One accepted connection: a libuv TCP handle plus hyper's `http1` connection future, polled
//! from libuv callbacks on the V8 thread (`drive`). The waker only marks the connection dirty;
//! `drive` re-polls until nothing woke it. A wake from outside a poll (a reply sent from a timer)
//! goes through the server's `uv_async` queue instead.
use std::{
  cell::{Cell, RefCell},
  ffi::c_int,
  future::Future,
  net::{Ipv4Addr, Ipv6Addr, SocketAddr},
  pin::Pin,
  rc::Rc,
  sync::{
    atomic::{AtomicBool, AtomicPtr, Ordering},
    Arc,
  },
  task::{Context, Wake, Waker},
  time::{Duration, Instant},
};

use hyper::server::conn::http1;

use super::{
  ffi::{self, Handle, Req},
  stream::{Io, SharedIo, UvStream},
  Server, Svc, WakeQueue,
};
use crate::conn::{ConnState, Expired, Timeouts};

/// Node's 16 KiB header cap (`maxHeaderSize`): a larger request head gets 431.
const MAX_HEAD: usize = 16 * 1024;

/// How long a finished connection waits for the peer to end after our FIN, discarding what it sends (the same wait as
/// Node's `req._dump()`, but bounded: a hostile client pins a socket for at most this long, and for at most
/// `LINGER_BYTES` of input). A client still uploading after it gets the reset an immediate close would have sent.
const LINGER: Duration = Duration::from_secs(2);

type Hyper = http1::Connection<UvStream, Svc>;

pub struct ConnWake {
  dirty: AtomicBool,
  in_poll: AtomicBool,
  /// `requestTimeout` of a streamed body ended the connection (set on a Tokio thread).
  killed: AtomicBool,
  conn: AtomicPtr<Conn>,
  queue: Arc<WakeQueue>,
}

impl ConnWake {
  /// Called with the connection's pointer when it is freed: late wakes find nothing.
  pub fn conn(&self) -> *const Conn {
    self.conn.load(Ordering::Acquire)
  }

  /// From any thread: the next loop turn closes the connection.
  fn kill(self: &Arc<Self>) {
    self.killed.store(true, Ordering::SeqCst);
    self.queue.push(self.clone());
  }
}

/// Set while `handle` waits for a request body that has not arrived. `Conn::drive` fires it once the connection
/// can make no progress without I/O: `handle` then stops waiting and streams the body to JS as it comes.
#[derive(Default)]
pub struct Idle {
  waiting: Cell<bool>,
  fired: Cell<bool>,
  /// The request in flight left part of its body to the `Upload` task: the reply must check whether it was read.
  pub streamed: Cell<bool>,
}

impl Idle {
  /// The caller waits for I/O: true when `drive` has already given up on it.
  pub fn wait(&self) -> bool {
    let fired = self.fired.take();
    self.waiting.set(!fired);
    fired
  }

  pub fn done(&self) {
    self.waiting.set(false);
    self.fired.set(false);
  }

  fn give_up(&self) -> bool {
    let waiting = self.waiting.replace(false);
    if waiting {
      self.fired.set(true);
    }
    waiting
  }
}

impl Wake for ConnWake {
  fn wake(self: Arc<Self>) {
    self.wake_by_ref();
  }

  fn wake_by_ref(self: &Arc<Self>) {
    self.dirty.store(true, Ordering::SeqCst);
    if !self.in_poll.load(Ordering::SeqCst) {
      self.queue.push(self.clone());
    }
  }
}

struct UvRawStream {
  rx: crate::stream::Receiver,
  guard: crate::request::AbortGuard,
  close_after: bool,
  /// RX-18: an upgraded socket. `rx` then holds raw bytes for the peer, and the reader feeds JS.
  up: Option<UvUpgrade>,
}

struct UvUpgrade {
  reader: crate::upgrade::Reader,
  /// JS has seen the end of the input (or stopped reading).
  read_done: bool,
  /// JS ended the output and our FIN is out.
  write_done: bool,
}

/// The connection as the direct writer sees it.
struct ConnPtr(*const Conn);

// SAFETY: only the V8 thread calls the writer, and the reader (which owns the writer) is dropped before the
// connection is freed: `Conn::close` drops it, and so does the drop of `Conn.raw` at the latest.
unsafe impl Send for ConnPtr {}

impl ConnPtr {
  fn direct_write(&self, chunk: &[u8]) -> crate::upgrade::Direct {
    // SAFETY: see `ConnPtr`; the connection is live while its reader is.
    unsafe { (*self.0).direct_write(chunk) }
  }
}

/// What one pass over an upgraded socket produced: the events JS has yet to see, and whether the socket is over.
struct Pass {
  events: Option<crate::uv::sink::Events>,
  finished: bool,
}

impl Pass {
  fn parked() -> Self {
    Self {
      events: None,
      finished: false,
    }
  }
}

/// What one pass over an upgraded socket's half did.
#[derive(PartialEq)]
enum Step {
  Idle,
  Progress,
  Abort,
}

pub struct Conn {
  direct: Cell<bool>,
  tcp: *mut Handle,
  pub io: SharedIo,
  /// Dropped as soon as hyper ends: that drops the request future, so a client that left reports its abort now.
  fut: RefCell<Option<Pin<Box<Hyper>>>>,
  raw: RefCell<Option<UvRawStream>>,
  handoff: Rc<RefCell<Option<crate::raw_stream::StreamHandoff>>>,
  peer: SocketAddr,
  wake: Arc<ConnWake>,
  waker: Waker,
  server: Rc<Server>,
  st: Arc<ConnState>,
  idle: Rc<Idle>,
  done: Cell<bool>,
  /// `uv_close` has started: shared with `Io` so re-entrant `closeAllConnections()` stops all `uv_*` calls.
  closed: Rc<Cell<bool>>,
  /// Hyper ended with an error (`socket.destroy()` or socket error): close immediately, do not linger.
  aborted: Cell<bool>,
  /// `shutdown` came while the future was being polled (from JS): apply it when the poll ends.
  shutdown: Cell<bool>,
  /// Graceful close asked: only a stalled request head can still expire.
  closing: Cell<bool>,
  /// Hyper is done and our FIN is out: input is discarded until the peer ends or this deadline.
  linger_until: Cell<Option<Instant>>,
}

fn write_uv_chunk(io: &mut Io, bytes: &[u8]) -> bool {
  if bytes.is_empty() {
    return true;
  }
  let mut hdr_buf = [0u8; 20];
  let hdr = crate::raw_stream::encode_chunk_header(bytes.len(), &mut hdr_buf);
  if bytes.len() <= 480 {
    let mut stack = [0u8; 512];
    let hlen = hdr.len();
    stack[..hlen].copy_from_slice(hdr);
    stack[hlen..hlen + bytes.len()].copy_from_slice(bytes);
    stack[hlen + bytes.len()..hlen + bytes.len() + 2].copy_from_slice(b"\r\n");
    return io.write(&stack[..hlen + bytes.len() + 2]).is_ok();
  }
  io.write(hdr).is_ok() && io.write(bytes).is_ok() && io.write(b"\r\n").is_ok()
}

impl Conn {
  fn make_fut(
    server: &Rc<Server>,
    peer: SocketAddr,
    io: &SharedIo,
    st: &Arc<ConnState>,
    idle: &Rc<Idle>,
    handoff: &Rc<RefCell<Option<crate::raw_stream::StreamHandoff>>>,
  ) -> Pin<Box<Hyper>> {
    Box::pin(http1::Builder::new().max_buf_size(MAX_HEAD).serve_connection(
      UvStream(io.clone()),
      Svc::new(server.clone(), peer, st.clone(), idle.clone(), handoff.clone()),
    ))
  }

  /// Boxes the connection, registers it with the server and polls it once (which starts reading).
  pub fn start(server: &Rc<Server>, tcp: *mut Handle, peer: SocketAddr) {
    let st = ConnState::polled();
    let idle = Rc::new(Idle::default());
    let handoff = Rc::new(RefCell::new(None));
    let closed = Rc::new(Cell::new(false));
    let io: SharedIo = Rc::new(RefCell::new(Io::new(tcp, st.clone(), closed.clone())));
    let fut = Self::make_fut(server, peer, &io, &st, &idle, &handoff);
    let wake = Arc::new(ConnWake {
      dirty: AtomicBool::new(false),
      in_poll: AtomicBool::new(false),
      killed: AtomicBool::new(false),
      conn: AtomicPtr::new(std::ptr::null_mut()),
      queue: server.queue().clone(),
    });
    let conn = Box::into_raw(Box::new(Conn {
      direct: Cell::new(
        server
          .native
          .json
          .as_ref()
          .is_some_and(|route| route.method != "GET" || route.stack.is_some()),
      ),
      tcp,
      io: io.clone(),
      fut: RefCell::new(Some(fut)),
      raw: RefCell::new(None),
      handoff,
      peer,
      waker: Waker::from(wake.clone()),
      wake: wake.clone(),
      server: server.clone(),
      st: st.clone(),
      idle,
      done: Cell::new(false),
      closed,
      aborted: Cell::new(false),
      shutdown: Cell::new(false),
      closing: Cell::new(false),
      linger_until: Cell::new(None),
    }));
    let w = wake.clone();
    let _ = st.on_kill.set(Box::new(move || w.kill()));
    // SAFETY: just boxed; freed only by on_close.
    unsafe {
      ffi::uv_handle_set_data(tcp, conn.cast());
    }
    wake.conn.store(conn, Ordering::Release);
    io.borrow_mut().set_owner(conn);
    server.add(conn);
    // SAFETY: as above.
    unsafe { (*conn).drive() };
  }

  // A miss hands the connection to hyper permanently, so partial heads never straddle parsers.
  pub fn direct_json(&self) -> bool {
    if !self.direct.replace(false) || self.closing.get() || self.io.borrow().inflight() != 0 {
      return false;
    }
    let data = self.io.borrow_mut().take_unread(usize::MAX);
    let get = self.server.stack_get(&data, self.peer);
    let Some(text) = get.as_deref().or_else(|| self.server.json_body(&data)) else {
      self.io.borrow_mut().prepend_unread(&data);
      return false;
    };
    // Like drive_fut, defer reentrant graceful shutdown until the reply is handed to libuv.
    let reply = {
      let _poll = self.fut.borrow_mut();
      let _active = crate::conn::Active::new(&self.st);
      self.server.json_wire(text)
    };
    if self.closed.get() {
      return true;
    }
    let Some(reply) = reply else {
      self.io.borrow_mut().prepend_unread(&data);
      self.st.note_read();
      return false;
    };
    if self.io.borrow_mut().write(&reply).is_err() {
      self.abort();
    } else if self.closing.get() {
      self.drive();
    } else {
      self.direct.set(true);
      self.arm_timer();
    }
    true
  }

  /// Polls the hyper connection until no wake is pending, then closes it if it has finished.
  pub fn drive(&self) {
    if self.closed.get() {
      return;
    }
    if self.wake.killed.load(Ordering::SeqCst) {
      return self.close();
    }
    if self.done.get() {
      // Hyper finished with writes still queued: each write callback retries the close.
      self.maybe_close();
      return;
    }
    if self.raw.borrow().is_some() {
      let upgraded = self.raw.borrow().as_ref().is_some_and(|r| r.up.is_some());
      if upgraded {
        self.drive_upgrade();
      } else if self.drive_raw() {
        self.drive_fut();
      }
      self.maybe_close();
      self.arm_timer();
      return;
    }
    self.drive_fut();
    self.maybe_close();
    self.arm_timer();
  }

  fn drive_fut(&self) {
    let Ok(mut slot) = self.fut.try_borrow_mut() else {
      return;
    };
    let mut cx = Context::from_waker(&self.waker);
    while let Some(fut) = slot.as_mut() {
      if self.shutdown.take() {
        fut.as_mut().graceful_shutdown();
      }
      self.wake.dirty.store(false, Ordering::SeqCst);
      let r = {
        // Cleared on unwind too: a panicking poll must not leave later wakes suppressed.
        let _polling = InPoll::enter(&self.wake.in_poll);
        fut.as_mut().poll(&mut cx)
      };
      if self.closed.get() {
        self.done.set(true);
        *slot = None;
        break;
      }
      if let std::task::Poll::Ready(res) = r {
        if res.is_err() && self.handoff.borrow().is_some() {
          let box_fut = slot.take().expect("fut present");
          drop(slot);
          if self.enter_raw(box_fut) {
            slot = self.fut.borrow_mut();
            continue;
          }
          return;
        }
        // A failed connection (client reset, destroy()) closes at once without lingering. Dropping the future
        // now makes a request still in flight report its abort (`AbortGuard`) at the moment the client left.
        if res.is_err() {
          self.aborted.set(true);
        }
        self.done.set(true);
        *slot = None;
        break;
      }
      let more = self.wake.dirty.load(Ordering::SeqCst) || self.shutdown.get();
      // Nothing left to do without I/O, and `handle` waits for a body: let it stream what comes.
      if !more && !self.idle.give_up() {
        break;
      }
    }
  }

  fn enter_raw(&self, box_fut: Pin<Box<Hyper>>) -> bool {
    let pending = self.handoff.borrow_mut().take();
    let parts = Pin::into_inner(box_fut).into_parts();
    if !parts.read_buf.is_empty() {
      self.io.borrow_mut().prepend_unread(&parts.read_buf);
    }
    drop(parts);
    let Some(h) = pending else {
      self.aborted.set(true);
      self.done.set(true);
      return false;
    };
    if h.upgrade.is_some() {
      return self.enter_upgrade(h);
    }
    let write_ok = self.io.borrow_mut().write(&h.head_bytes).is_ok();
    drop(h.head_bytes);
    if !write_ok {
      drop(h.guard);
      self.aborted.set(true);
      self.done.set(true);
      return false;
    }
    *self.raw.borrow_mut() = Some(UvRawStream {
      rx: h.rx,
      guard: h.guard,
      close_after: h.close_after,
      up: None,
    });
    self.io.borrow_mut().start_reading();
    self.drive_raw()
  }

  /// RX-18: JS took the socket. hyper is gone; the bytes it had read behind the request head are first in line.
  fn enter_upgrade(&self, h: crate::raw_stream::StreamHandoff) -> bool {
    let Some(reader) = h.upgrade else { return false };
    let me = ConnPtr(self);
    reader.gate.direct.install(move |chunk| me.direct_write(chunk));
    *self.raw.borrow_mut() = Some(UvRawStream {
      rx: h.rx,
      guard: h.guard,
      close_after: true,
      up: Some(UvUpgrade {
        reader,
        read_done: false,
        write_done: false,
      }),
    });
    self.io.borrow_mut().start_reading();
    self.drive_upgrade();
    false
  }

  /// Drives an upgraded socket until neither half can move. JS runs between passes, with no borrow held, so its
  /// writes (the `ws` echo) mark the connection dirty and the next pass sends them: no loop turn in between.
  fn drive_upgrade(&self) {
    let _polling = InPoll::enter(&self.wake.in_poll);
    loop {
      let pass = self.upgrade_pass();
      Self::deliver(pass.events);
      if pass.finished {
        self.done.set(true);
        self.close();
        return;
      }
      if self.closed.get() {
        return; // JS closed the connection (`destroy()`, `closeAllConnections()`): nothing is left to drive
      }
      // What JS did while it ran (a write, a pull, a destroy) woke this connection, so `dirty` says if it needs a pass.
      if !self.wake.dirty.load(Ordering::SeqCst) {
        return;
      }
    }
  }

  /// One pass over both halves of an upgraded socket until neither can move. Both halves done (or one failed)
  /// finishes it.
  fn upgrade_pass(&self) -> Pass {
    let Ok(mut slot) = self.raw.try_borrow_mut() else {
      return Pass::parked();
    };
    let cx = Context::from_waker(&self.waker);
    loop {
      self.shutdown.take(); // a graceful server close waits for upgraded sockets, as Node's does
      let Some(UvRawStream { rx, up: Some(up), .. }) = slot.as_mut() else {
        return Pass::parked();
      };
      if self.closed.get() {
        break;
      }
      self.wake.dirty.store(false, Ordering::SeqCst);
      let (r, w) = (self.pump_read(up, &cx), self.pump_write(rx, up, &cx));
      if r == Step::Abort || w == Step::Abort {
        self.aborted.set(true);
        break;
      }
      if up.read_done && up.write_done && self.io.borrow().inflight() == 0 {
        break;
      }
      if r == Step::Idle && w == Step::Idle && !self.wake.dirty.load(Ordering::SeqCst) {
        return Pass {
          events: up.reader.take_events(),
          finished: false,
        };
      }
    }
    // The socket is over: tell JS the input is done (`Reader::fail`; the drop only repeats it), then let go of it.
    let events = slot.as_mut().and_then(|raw| raw.up.as_mut()).and_then(|up| {
      up.reader.fail("closed");
      up.reader.take_events()
    });
    *slot = None; // releases the abort guard
    Pass { events, finished: true }
  }

  /// JS wrote to the upgraded socket and nothing is queued ahead (`upgrade::Direct`): hand it to libuv now.
  fn direct_write(&self, chunk: &[u8]) -> crate::upgrade::Direct {
    use crate::upgrade::Direct;
    if self.closed.get() || self.done.get() {
      return Direct::No;
    }
    let Ok(mut io) = self.io.try_borrow_mut() else {
      return Direct::No;
    };
    if io.inflight() >= crate::stream::HIGH_WATER || io.write(chunk).is_err() {
      return Direct::No; // the queue and its backpressure take over, a failed socket aborts in the lane's pass
    }
    Direct::Done
  }

  fn pump_read(&self, up: &mut UvUpgrade, cx: &Context<'_>) -> Step {
    let mut io = self.io.borrow_mut();
    if up.read_done {
      return Step::Idle;
    }
    // Also parks this connection's waker on the gate: JS destroying the socket (or pulling) wakes it.
    if up.reader.gate.poll_closed(cx).is_ready() {
      up.read_done = true; // JS destroyed the socket: nobody wants more input
      return Step::Progress;
    }
    if !io.has_unread() {
      io.start_reading(); // may fail: then the failure below ends the socket
    }
    let failed = io.is_eof_or_failed() && !io.at_eof();
    if failed && !io.has_unread() {
      // A reset is reported at once, also while JS is not pulling: the connection is dead either way.
      let err = io
        .take_error()
        .unwrap_or_else(|| std::io::Error::from(std::io::ErrorKind::ConnectionReset));
      up.reader.fail_io(&err);
      return Step::Abort;
    }
    if !io.has_unread() && !io.at_eof() {
      return Step::Idle;
    }
    match up.reader.gate.poll_take(cx) {
      std::task::Poll::Pending => Step::Idle,
      std::task::Poll::Ready(false) => {
        up.read_done = true;
        Step::Progress
      }
      std::task::Poll::Ready(true) if io.has_unread() => {
        let chunk = io.take_unread(crate::upgrade::CHUNK);
        up.reader.gate.spend(chunk.len());
        up.reader.data(chunk);
        Step::Progress
      }
      std::task::Poll::Ready(true) => {
        up.reader.eof(); // only an end of input is left to tell
        up.read_done = true;
        Step::Progress
      }
    }
  }

  fn pump_write(&self, rx: &mut crate::stream::Receiver, up: &mut UvUpgrade, cx: &Context<'_>) -> Step {
    if up.write_done {
      return Step::Idle;
    }
    // `destroy()` without `end()` drops what is queued, also while libuv holds a full write queue.
    if rx.poll_abort(cx).is_ready() {
      return Step::Abort;
    }
    if self.io.borrow().inflight() >= crate::stream::HIGH_WATER {
      return Step::Idle;
    }
    match rx.poll_recv(cx) {
      std::task::Poll::Ready(Some(Ok(bytes))) => {
        if self.io.borrow_mut().write(&bytes).is_err() {
          return Step::Abort;
        }
        rx.release(bytes.len());
        Step::Progress
      }
      std::task::Poll::Ready(Some(Err(_))) => Step::Abort,
      // JS ended the output: FIN once libuv has taken every queued byte (the write callback re-polls).
      std::task::Poll::Ready(None) if self.io.borrow().inflight() == 0 => {
        up.write_done = true;
        if self.shutdown_write() {
          Step::Progress
        } else {
          Step::Abort
        }
      }
      std::task::Poll::Ready(None) | std::task::Poll::Pending => Step::Idle,
    }
  }

  fn abort_raw(&self, mut raw_slot: std::cell::RefMut<'_, Option<UvRawStream>>) -> bool {
    *raw_slot = None;
    drop(raw_slot);
    self.aborted.set(true);
    self.done.set(true);
    self.close();
    false
  }

  fn finish_raw_uv(&self, mut raw: UvRawStream) -> bool {
    raw.guard.armed = false;
    let close_after = raw.close_after;
    let ok = self.io.borrow_mut().write(b"0\r\n\r\n").is_ok();
    drop(raw);
    if !ok {
      self.aborted.set(true);
      self.done.set(true);
      return false;
    }
    if close_after || self.closing.get() {
      self.done.set(true);
      return false;
    }
    *self.fut.borrow_mut() = Some(Self::make_fut(
      &self.server,
      self.peer,
      &self.io,
      &self.st,
      &self.idle,
      &self.handoff,
    ));
    true
  }

  fn drive_raw(&self) -> bool {
    let Ok(mut raw_slot) = self.raw.try_borrow_mut() else {
      return false;
    };
    let cx = Context::from_waker(&self.waker);
    let _polling = InPoll::enter(&self.wake.in_poll);
    loop {
      if self.shutdown.take() {
        self.closing.set(true);
      }
      if self.closed.get() {
        *raw_slot = None;
        self.done.set(true);
        return false;
      }
      if self.io.borrow().is_eof_or_failed() || raw_slot.as_ref().is_some_and(|r| r.rx.is_aborted()) {
        return self.abort_raw(raw_slot);
      }
      self.wake.dirty.store(false, Ordering::SeqCst);
      if self.io.borrow().inflight() >= crate::stream::HIGH_WATER {
        if raw_slot.as_ref().is_some_and(|r| r.rx.poll_abort(&cx).is_ready()) {
          return self.abort_raw(raw_slot);
        }
        if !self.wake.dirty.load(Ordering::SeqCst) {
          return false;
        }
        continue;
      }
      let Some(raw) = raw_slot.as_mut() else {
        return false;
      };
      match raw.rx.poll_recv(&cx) {
        std::task::Poll::Ready(Some(Ok(bytes))) => {
          let n = bytes.len();
          let ok = write_uv_chunk(&mut self.io.borrow_mut(), &bytes);
          if !ok {
            return self.abort_raw(raw_slot);
          }
          raw.rx.release(n);
        }
        std::task::Poll::Ready(Some(Err(_))) => return self.abort_raw(raw_slot),
        std::task::Poll::Ready(None) => {
          let raw = raw_slot.take().expect("raw present");
          return self.finish_raw_uv(raw);
        }
        std::task::Poll::Pending => {
          self.io.borrow_mut().start_reading();
          if !self.wake.dirty.load(Ordering::SeqCst) {
            return false;
          }
        }
      }
    }
  }

  /// A connection that went idle has a keep-alive deadline, earlier than the head deadline the timer was armed with
  /// for a new connection. `arm` only moves the timer earlier (and restarts it after it stopped while every
  /// connection had a request in flight), so calling it at every idle turn is cheap and never misses a deadline.
  fn arm_timer(&self) {
    if !self.st.is_idle() || self.st.in_head() || self.closed.get() {
      return;
    }
    if let Some(d) = self.deadline(&self.server.timeouts) {
      self.server.arm(d);
    }
  }

  /// Graceful: idle connections end now, one with a request in flight ends after its response.
  pub fn shutdown(&self) {
    self.closing.set(true);
    self.shutdown.set(true);
    self.drive();
  }

  /// `closeIdleConnections()`: a connection with no request in flight ends gracefully.
  pub fn shutdown_if_idle(&self) {
    if self.st.is_idle() {
      self.shutdown();
    }
  }

  /// The next moment a timer of this connection could expire (RX-09 rules).
  pub(super) fn deadline(&self, t: &Timeouts) -> Option<std::time::Duration> {
    if let Some(until) = self.linger_until.get() {
      return Some(until.saturating_duration_since(Instant::now()));
    }
    let at = self.st.deadline(t, self.closing.get())?;
    Some(at.saturating_duration_since(tokio::time::Instant::now()))
  }

  pub fn expire(&self, t: &Timeouts) {
    if let Some(until) = self.linger_until.get() {
      if Instant::now() >= until {
        self.close();
      }
      return;
    }
    match self.st.expired(t, self.closing.get()) {
      Some(Expired::Headers) => self.close(),
      Some(Expired::KeepAlive) => self.shutdown(),
      None => {}
    }
  }

  /// Hyper is done and every write is out: half-close and linger (a close with unread input sends RST, which can
  /// destroy a reply the client has not read yet), then close. A graceful server close or abort does not wait.
  fn maybe_close(&self) {
    if self.closed.get() || !self.done.get() || self.io.borrow().inflight() != 0 {
      return;
    }
    let lingering = self.linger_until.get().is_some();
    if self.closing.get()
      || self.aborted.get()
      || (lingering && self.io.borrow().linger_over())
      || (!lingering && !self.begin_linger())
    {
      self.close();
    }
  }

  /// Sends FIN and keeps reading to discard. False: the peer or handle is gone already or the half-close failed.
  fn begin_linger(&self) -> bool {
    if self.closed.get() || !self.io.borrow_mut().discard_input() {
      return false;
    }
    let started = self.shutdown_write();
    if started {
      self.linger_until.set(Some(Instant::now() + LINGER));
      self.server.arm(LINGER);
    }
    started
  }

  /// Half-closes the socket (FIN). False: libuv refused.
  fn shutdown_write(&self) -> bool {
    // SAFETY: the request is zeroed memory of libuv's own size, freed only in `on_shutdown`, which runs once, before
    // the handle's close callback frees this connection (uv_close cancels a pending shutdown through it).
    unsafe {
      let size = ffi::uv_req_size(ffi::UV_SHUTDOWN);
      let req = ffi::alloc(size);
      ffi::uv_req_set_data(req, std::ptr::from_ref(self).cast_mut().cast());
      let rc = ffi::uv_shutdown(req, self.tcp, on_shutdown);
      if rc < 0 {
        ffi::free(req, size);
      }
      rc >= 0
    }
  }

  /// Closes the handle now; pending writes are cancelled and `on_close` frees the connection.
  pub fn close(&self) {
    let events = self.release_raw();
    if !self.closed.replace(true) {
      // SAFETY: tcp is live until on_close.
      unsafe { ffi::uv_close(self.tcp, on_close) };
    }
    Self::deliver(events);
  }

  /// Drops a raw stream that no pass holds. An upgraded socket's last event (`closed`) goes to JS from here: the
  /// reader's drop only queues it (`upgrade::Sink::Local`), and nobody delivers a queue that is gone.
  fn release_raw(&self) -> Option<crate::uv::sink::Events> {
    let mut raw = self.raw.try_borrow_mut().ok()?;
    let events = raw.as_mut().and_then(|r| r.up.as_mut()).and_then(|up| {
      up.reader.fail("closed");
      up.reader.take_events()
    });
    *raw = None;
    events
  }

  /// Calls JS with no borrow held: it may re-enter the lane.
  fn deliver(events: Option<crate::uv::sink::Events>) {
    if let Some((target, events)) = events {
      target.deliver(events);
    }
  }

  /// Aborts a failed connection immediately: drops hyper's future (firing `AbortGuard`) and closes the handle.
  pub fn abort(&self) {
    self.aborted.set(true);
    self.done.set(true);
    let events = self.release_raw();
    if let Ok(mut slot) = self.fut.try_borrow_mut() {
      *slot = None;
    }
    self.close();
    Self::deliver(events);
  }
}

/// Sets `in_poll` for the scope of one poll, and clears it on drop (unwind included).
struct InPoll<'a>(&'a AtomicBool);

impl<'a> InPoll<'a> {
  fn enter(flag: &'a AtomicBool) -> Self {
    flag.store(true, Ordering::SeqCst);
    Self(flag)
  }
}

impl Drop for InPoll<'_> {
  fn drop(&mut self) {
    self.0.store(false, Ordering::SeqCst);
  }
}

/// Runs a libuv callback for the connection on `h`. A panic closes only that connection (the
/// panic hook has already logged it); it must never unwind into libuv.
pub fn guarded(h: *mut Handle, f: impl FnOnce(&Conn)) {
  // SAFETY: data is the Box<Conn> leaked by Conn::start, alive until its close callback.
  let conn = unsafe { &*ffi::uv_handle_get_data(h).cast::<Conn>() };
  if super::contain(|| f(conn)).is_err() {
    conn.close();
  }
}

extern "C" fn on_shutdown(req: *mut Req, status: c_int) {
  // SAFETY: the data is the connection that started the shutdown; it is freed after this callback (see begin_linger).
  let conn = unsafe { &*ffi::uv_req_get_data(req).cast::<Conn>() };
  let r = super::contain(|| {
    // SAFETY: allocated by begin_linger with this size.
    unsafe { ffi::free(req, ffi::uv_req_size(ffi::UV_SHUTDOWN)) };
    if status != 0 {
      conn.close(); // the FIN failed, or uv_close cancelled it
    }
  });
  if r.is_err() {
    conn.close();
  }
}

extern "C" fn on_close(h: *mut Handle) {
  // A panic here is logged by the panic hook and must not unwind into libuv. Each step has its
  // own guard, so the server still learns that the connection is gone (`check_drained`).
  // SAFETY: the last libuv callback for this handle; every write callback ran before it.
  let conn = unsafe { Box::from_raw(ffi::uv_handle_get_data(h).cast::<Conn>()) };
  let server = conn.server.clone();
  let _ = super::contain(|| {
    conn.wake.conn.store(std::ptr::null_mut(), Ordering::Release);
    // SAFETY: allocated by accept with this size.
    unsafe { ffi::free(h, ffi::uv_handle_size(ffi::UV_TCP)) };
    server.remove(&*conn);
    #[cfg(feature = "test-hooks")]
    crate::panic::fire_uv_close();
  });
  let _ = super::contain(move || drop(conn));
  let _ = super::contain(|| server.check_drained());
}

/// The peer of an accepted socket; unspecified when libuv cannot say.
pub fn peer_addr(tcp: *const Handle) -> SocketAddr {
  let mut ss = [0u8; 128];
  let mut len: c_int = ss.len() as c_int;
  // SAFETY: ss is a sockaddr_storage-sized buffer.
  let rc = unsafe { ffi::uv_tcp_getpeername(tcp, ss.as_mut_ptr().cast(), &mut len) };
  // BSD sockaddr has a length byte first; Linux and Windows start with a 16-bit family.
  #[cfg(target_os = "macos")]
  let family = u16::from(ss[1]);
  #[cfg(not(target_os = "macos"))]
  let family = u16::from_ne_bytes([ss[0], ss[1]]);
  let port = u16::from_be_bytes([ss[2], ss[3]]);
  const V6: [u16; 3] = [10, 30, 23]; // AF_INET6 on Linux, macOS, Windows
  match family {
    2 if rc == 0 => SocketAddr::from((Ipv4Addr::new(ss[4], ss[5], ss[6], ss[7]), port)),
    f if rc == 0 && V6.contains(&f) => {
      let ip: [u8; 16] = ss[8..24].try_into().unwrap_or_default();
      SocketAddr::from((Ipv6Addr::from(ip), port))
    }
    _ => SocketAddr::from((Ipv4Addr::UNSPECIFIED, 0)),
  }
}
