//! One accepted connection: a libuv TCP handle plus hyper's `http1` connection future, polled
//! from libuv callbacks on the V8 thread (`drive`). The waker only marks the connection dirty;
//! `drive` re-polls until nothing woke it. A wake from outside a poll (a reply sent from a timer)
//! goes through the server's `uv_async` queue instead.
use std::{
  cell::{Cell, RefCell},
  ffi::c_int,
  future::Future,
  net::{Ipv4Addr, Ipv6Addr, SocketAddr},
  panic::{catch_unwind, AssertUnwindSafe},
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

/// Node's 16 KiB header cap (`maxHeaderSize`): a larger request head gets 431.
const MAX_HEAD: usize = 16 * 1024;

type Hyper = http1::Connection<UvStream, Svc>;

pub struct ConnWake {
  dirty: AtomicBool,
  in_poll: AtomicBool,
  conn: AtomicPtr<Conn>,
  queue: Arc<WakeQueue>,
}

impl ConnWake {
  /// Called with the connection's pointer when it is freed: late wakes find nothing.
  pub fn conn(&self) -> *const Conn {
    self.conn.load(Ordering::Acquire)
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
  fut: RefCell<Pin<Box<Hyper>>>,
  wake: Arc<ConnWake>,
  waker: Waker,
  server: Rc<Server>,
  done: Cell<bool>,
  closed: Cell<bool>,
  /// `shutdown` came while the future was being polled (from JS): apply it when the poll ends.
  shutdown: Cell<bool>,
}

impl Conn {
  /// Boxes the connection, registers it with the server and polls it once (which starts reading).
  pub fn start(server: &Rc<Server>, tcp: *mut Handle, peer: SocketAddr) {
    let io: SharedIo = Rc::new(RefCell::new(Io::new(tcp)));
    let fut = http1::Builder::new()
      .max_buf_size(MAX_HEAD)
      .serve_connection(UvStream(io.clone()), Svc::new(server.clone(), peer));
    let wake = Arc::new(ConnWake {
      dirty: AtomicBool::new(false),
      in_poll: AtomicBool::new(false),
      conn: AtomicPtr::new(std::ptr::null_mut()),
      queue: server.queue().clone(),
    });
    let conn = Box::into_raw(Box::new(Conn {
      tcp,
      io: io.clone(),
      fut: RefCell::new(Box::pin(fut)),
      waker: Waker::from(wake.clone()),
      wake: wake.clone(),
      server: server.clone(),
      done: Cell::new(false),
      closed: Cell::new(false),
      shutdown: Cell::new(false),
    }));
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
    if self.done.get() {
      // Hyper finished with writes still queued: each write callback retries the close.
      self.maybe_close();
      return;
    }
    let Ok(mut fut) = self.fut.try_borrow_mut() else { return };
    let mut cx = Context::from_waker(&self.waker);
    loop {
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
        // ponytail: a failed connection (client reset, destroy()) closes silently; RX-22 decides what to log.
        self.done.set(true);
        break;
      }
      if !self.wake.dirty.load(Ordering::SeqCst) && !self.shutdown.get() {
        break;
      }
    }
    drop(fut);
    self.maybe_close();
  }

  /// Graceful: idle connections end now, one with a request in flight ends after its response.
  pub fn shutdown(&self) {
    self.shutdown.set(true);
    self.drive();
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
  if catch_unwind(AssertUnwindSafe(|| f(conn))).is_err() {
    conn.close();
  }
}

extern "C" fn on_close(h: *mut Handle) {
  // A panic here is logged by the panic hook and must not unwind into libuv. Each step has its
  // own guard, so the server still learns that the connection is gone (`check_drained`).
  // SAFETY: the last libuv callback for this handle; every write callback ran before it.
  let conn = unsafe { Box::from_raw(ffi::uv_handle_get_data(h).cast::<Conn>()) };
  let server = conn.server.clone();
  let _ = catch_unwind(AssertUnwindSafe(|| {
    conn.wake.conn.store(std::ptr::null_mut(), Ordering::Release);
    // SAFETY: allocated by accept with this size.
    unsafe { ffi::free(h, ffi::uv_handle_size(ffi::UV_TCP)) };
    server.remove(&*conn);
    #[cfg(feature = "test-hooks")]
    crate::panic::fire_uv_close();
  }));
  let _ = catch_unwind(AssertUnwindSafe(move || drop(conn)));
  let _ = catch_unwind(AssertUnwindSafe(|| server.check_drained()));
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
