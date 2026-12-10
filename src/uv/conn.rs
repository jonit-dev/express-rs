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
};

use hyper::server::conn::http1;

use super::{
  ffi::{self, Handle},
  stream::{Io, SharedIo, UvStream},
  Server, Svc, WakeQueue,
};
use crate::conn::{ConnState, Expired, Timeouts};

/// Node's 16 KiB header cap (`maxHeaderSize`): a larger request head gets 431.
const MAX_HEAD: usize = 16 * 1024;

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

pub struct Conn {
  tcp: *mut Handle,
  pub io: SharedIo,
  /// Dropped as soon as hyper ends: that drops the request future, so a client that left reports its abort now.
  fut: RefCell<Option<Pin<Box<Hyper>>>>,
  wake: Arc<ConnWake>,
  waker: Waker,
  server: Rc<Server>,
  st: Arc<ConnState>,
  idle: Rc<Idle>,
  done: Cell<bool>,
  closed: Cell<bool>,
  /// `shutdown` came while the future was being polled (from JS): apply it when the poll ends.
  shutdown: Cell<bool>,
  /// Graceful close asked: only a stalled request head can still expire.
  closing: Cell<bool>,
  /// The server's timer already covers this connection's idle (keep-alive) deadline, which only moves later.
  idle_armed: Cell<bool>,
}

impl Conn {
  /// Boxes the connection, registers it with the server and polls it once (which starts reading).
  pub fn start(server: &Rc<Server>, tcp: *mut Handle, peer: SocketAddr) {
    let st = ConnState::polled();
    let idle = Rc::new(Idle::default());
    let io: SharedIo = Rc::new(RefCell::new(Io::new(tcp, st.clone())));
    let fut = http1::Builder::new().max_buf_size(MAX_HEAD).serve_connection(
      UvStream(io.clone()),
      Svc::new(server.clone(), peer, st.clone(), idle.clone()),
    );
    let wake = Arc::new(ConnWake {
      dirty: AtomicBool::new(false),
      in_poll: AtomicBool::new(false),
      killed: AtomicBool::new(false),
      conn: AtomicPtr::new(std::ptr::null_mut()),
      queue: server.queue().clone(),
    });
    let conn = Box::into_raw(Box::new(Conn {
      tcp,
      io: io.clone(),
      fut: RefCell::new(Some(Box::pin(fut))),
      waker: Waker::from(wake.clone()),
      wake: wake.clone(),
      server: server.clone(),
      st: st.clone(),
      idle,
      done: Cell::new(false),
      closed: Cell::new(false),
      shutdown: Cell::new(false),
      closing: Cell::new(false),
      idle_armed: Cell::new(false),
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
      if r.is_ready() {
        // A failed connection (client reset, destroy()) closes silently. Dropping the future now makes a request
        // still in flight report its abort (`AbortGuard`) at the moment the client left.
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
    drop(slot);
    self.maybe_close();
    self.arm_timer();
  }

  /// A connection that has served a request has a keep-alive deadline, earlier than the head deadline the timer was
  /// armed with for a new connection. Arm once: later requests only push the deadline back, and an early tick is cheap.
  fn arm_timer(&self) {
    if self.idle_armed.get() || !self.st.is_idle() || self.st.in_head() || self.closed.get() {
      return;
    }
    self.idle_armed.set(true);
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
    let at = self.st.deadline(t, self.closing.get())?;
    Some(at.saturating_duration_since(tokio::time::Instant::now()))
  }

  pub fn expire(&self, t: &Timeouts) {
    match self.st.expired(t, self.closing.get()) {
      Some(Expired::Headers) => self.close(),
      Some(Expired::KeepAlive) => self.shutdown(),
      None => {}
    }
  }

  fn maybe_close(&self) {
    if self.done.get() && self.io.borrow().inflight() == 0 {
      self.close();
    }
  }

  /// Closes the handle now; pending writes are cancelled and `on_close` frees the connection.
  pub fn close(&self) {
    if !self.closed.replace(true) {
      // SAFETY: tcp is live until on_close.
      unsafe { ffi::uv_close(self.tcp, on_close) };
    }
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
