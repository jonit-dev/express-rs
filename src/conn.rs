//! RX-09: one connection's lifecycle as Node's `http.Server` runs it: `keepAliveTimeout` (+
//! `keepAliveTimeoutBuffer`) on an idle keep-alive connection, `headersTimeout` from the first
//! byte of a request head, `requestTimeout` for the whole request (see `upload.rs`), and the
//! server-wide `close()`, `closeIdleConnections()` and `closeAllConnections()` signals.
use std::{
  io,
  pin::Pin,
  sync::{
    atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering},
    Arc, OnceLock,
  },
  task::{Context, Poll},
  time::Duration,
};

use tokio::{
  io::{AsyncRead, AsyncWrite, ReadBuf},
  net::TcpStream,
  sync::{watch, Notify},
  time::Instant,
};

/// Node's server timeouts in ms; 0 disables one. Read at each check, so a change applies at once.
pub struct Timeouts {
  pub keep_alive: AtomicU32,
  pub keep_alive_buffer: AtomicU32,
  pub headers: AtomicU32,
  pub request: AtomicU32,
}

impl Default for Timeouts {
  fn default() -> Self {
    Self {
      keep_alive: AtomicU32::new(5_000),
      keep_alive_buffer: AtomicU32::new(1_000),
      headers: AtomicU32::new(60_000),
      request: AtomicU32::new(300_000),
    }
  }
}

impl Timeouts {
  fn ms(v: &AtomicU32) -> Option<Duration> {
    Some(v.load(Ordering::Relaxed))
      .filter(|&ms| ms > 0)
      .map(|ms| Duration::from_millis(ms as u64))
  }

  /// Sets one timeout by Node's name (ms, 0 = off). False: unknown name.
  pub fn set(&self, name: &str, ms: u32) -> bool {
    let slot = match name {
      "keepAliveTimeout" => &self.keep_alive,
      "keepAliveTimeoutBuffer" => &self.keep_alive_buffer,
      "headersTimeout" => &self.headers,
      "requestTimeout" => &self.request,
      _ => return false,
    };
    slot.store(ms, Ordering::Relaxed);
    true
  }

  /// The request deadline from now, or None when `requestTimeout` is 0.
  pub fn request(&self) -> Option<Duration> {
    Self::ms(&self.request)
  }
}

/// Server-wide signals. Counters, so each call reaches the connections open at that moment.
#[derive(Default)]
pub struct Lifecycle {
  pub stop: watch::Sender<bool>,
  pub close_idle: watch::Sender<u64>,
  pub close_all: watch::Sender<u64>,
  /// Open connections; the server drains when it reaches 0 after `stop`.
  pub live: watch::Sender<usize>,
}

/// Coarse monotonic ms, shared by every connection.
fn now_ms() -> u64 {
  static BASE: OnceLock<Instant> = OnceLock::new();
  BASE.get_or_init(Instant::now).elapsed().as_millis() as u64 + 1
}

/// What the watchdog of one connection needs to know.
pub struct ConnState {
  /// Last time bytes moved either way.
  last: AtomicU64,
  /// When the current request head began (0: none in progress).
  head_start: AtomicU64,
  /// Requests in flight on this connection.
  active: AtomicUsize,
  pub(crate) idle: Notify,
  /// Ends the connection at once (`requestTimeout` from the body reader).
  pub(crate) kill: Notify,
  /// A lane with no task per connection (libuv, RX-22) learns of `kill` here: it runs on the caller's thread.
  pub on_kill: OnceLock<Box<dyn Fn() + Send + Sync>>,
  /// A task waits on `idle` (the Tokio lane). The libuv lane reads this state from its timer instead, so a request
  /// that ends costs it no wake and no clock read.
  watched: bool,
  /// HTTP/2 connections multiplex control frames (WINDOW_UPDATE, PING, SETTINGS) when idle;
  /// those must not arm `headersTimeout`.
  h2: AtomicBool,
}

impl ConnState {
  pub(crate) fn new() -> Arc<Self> {
    Self::with(true)
  }

  /// For a connection whose timers are polled (the libuv lane).
  #[cfg(unix)]
  pub(crate) fn polled() -> Arc<Self> {
    Self::with(false)
  }

  fn with(watched: bool) -> Arc<Self> {
    let now = now_ms();
    Arc::new(Self {
      last: AtomicU64::new(now),
      // A fresh connection is waiting for its first head: headersTimeout applies, as in Node.
      head_start: AtomicU64::new(now),
      active: AtomicUsize::new(0),
      idle: Notify::new(),
      kill: Notify::new(),
      on_kill: OnceLock::new(),
      watched,
      h2: AtomicBool::new(false),
    })
  }

  /// Marks this connection as HTTP/2 so idle control frames do not re-arm `headersTimeout`.
  pub(crate) fn set_h2(&self) {
    self.h2.store(true, Ordering::Release);
    self.head_start.store(0, Ordering::Release);
  }

  /// Bytes arrived: the connection is live, and the first ones of a request begin its head.
  pub(crate) fn note_read(&self) {
    let now = now_ms();
    self.last.store(now, Ordering::Release);
    if self.active.load(Ordering::Acquire) != 0 || self.h2.load(Ordering::Acquire) {
      return;
    }
    if self.watched {
      let _ = self
        .head_start
        .compare_exchange(0, now, Ordering::AcqRel, Ordering::Relaxed);
    } else if self.head_start.load(Ordering::Relaxed) == 0 {
      self.head_start.store(now, Ordering::Release); // one thread writes a polled connection: no locked op
    }
  }

  pub(crate) fn note_write(&self) {
    self.last.store(now_ms(), Ordering::Release);
  }

  /// No request in flight.
  pub(crate) fn is_idle(&self) -> bool {
    self.active.load(Ordering::Acquire) == 0
  }

  /// A request head has begun and is not complete (`headersTimeout` runs), or the connection is new.
  #[cfg(unix)]
  pub(crate) fn in_head(&self) -> bool {
    self.head_start.load(Ordering::Acquire) != 0
  }

  /// Ends the connection now (`requestTimeout` for a streamed body).
  pub fn kill(&self) {
    self.kill.notify_one();
    if let Some(f) = self.on_kill.get() {
      f();
    }
  }
}

/// Held while a request is in flight; moves into a streamed body (as the abort guard does).
pub struct Active(Arc<ConnState>);

impl Active {
  pub fn new(st: &Arc<ConnState>) -> Self {
    if st.watched {
      st.active.fetch_add(1, Ordering::AcqRel);
    } else {
      // One thread counts a polled connection: a plain load and store, not a locked add.
      st.active
        .store(st.active.load(Ordering::Relaxed) + 1, Ordering::Release);
    }
    st.head_start.store(0, Ordering::Release);
    Self(st.clone())
  }
}

impl Drop for Active {
  fn drop(&mut self) {
    let st = &self.0;
    // Unwatched (libuv lane): the bytes of the reply move `last`, and the timer finds the connection idle by itself.
    if st.watched {
      st.last.store(now_ms(), Ordering::Release);
    }
    if !st.watched {
      st.active
        .store(st.active.load(Ordering::Relaxed) - 1, Ordering::Release);
    } else if st.active.fetch_sub(1, Ordering::AcqRel) == 1 {
      st.idle.notify_one();
    }
  }
}

/// The TCP stream, noting when bytes move (for the idle and head timers).
pub struct Tracked {
  io: TcpStream,
  st: Arc<ConnState>,
}

impl Tracked {
  /// A second descriptor of the same socket (RX-18: upgraded sockets take direct writes from the V8 thread).
  #[cfg(unix)]
  pub fn dup_std(&self) -> io::Result<std::net::TcpStream> {
    Ok(std::os::fd::AsFd::as_fd(&self.io).try_clone_to_owned()?.into())
  }
}

impl AsyncRead for Tracked {
  fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
    let before = buf.filled().len();
    let res = Pin::new(&mut self.io).poll_read(cx, buf);
    if matches!(res, Poll::Ready(Ok(()))) && buf.filled().len() > before {
      self.st.note_read();
    }
    res
  }
}

impl AsyncWrite for Tracked {
  fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
    let res = Pin::new(&mut self.io).poll_write(cx, buf);
    if matches!(res, Poll::Ready(Ok(n)) if n > 0) {
      self.st.note_write();
    }
    res
  }

  fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
    Pin::new(&mut self.io).poll_flush(cx)
  }

  fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
    Pin::new(&mut self.io).poll_shutdown(cx)
  }
}

/// `requestTimeout` for a streamed body: past `at`, the connection is dropped.
pub struct Deadline {
  pub at: Instant,
  pub conn: Arc<ConnState>,
}

impl Tracked {
  pub(crate) fn from_parts(io: TcpStream, st: Arc<ConnState>) -> Self {
    Self { io, st }
  }

  pub(crate) fn inner(&self) -> &TcpStream {
    &self.io
  }

  pub(crate) fn note_read(&self) {
    self.st.note_read();
  }
}

/// What the watchdog found when its timer fired.
pub(crate) enum Expired {
  /// Idle keep-alive past `keepAliveTimeout`: close gracefully.
  KeepAlive,
  /// A head still incomplete past `headersTimeout`: drop the connection.
  Headers,
}

impl ConnState {
  /// The next moment a timer could expire, or None while a request is in flight.
  /// `closing`: graceful shutdown already asked; only a stalled head can still expire.
  pub(crate) fn deadline(&self, t: &Timeouts, closing: bool) -> Option<Instant> {
    if self.active.load(Ordering::Acquire) > 0 {
      return None;
    }
    let now = now_ms();
    let at = |from: u64, d: Duration| from + d.as_millis() as u64;
    let head = self.head_start.load(Ordering::Acquire);
    let headers = Timeouts::ms(&t.headers);
    let due = if head > 0 {
      headers.map(|d| at(head, d))
    } else {
      let ka = Timeouts::ms(&t.keep_alive).filter(|_| !closing).map(|d| {
        at(
          self.last.load(Ordering::Acquire),
          d + Duration::from_millis(t.keep_alive_buffer.load(Ordering::Relaxed) as u64),
        )
      });
      // Bytes may start a head while we sleep: wake within headersTimeout to re-check.
      [ka, headers.map(|d| at(now, d))].into_iter().flatten().min()
    }?;
    Some(Instant::now() + Duration::from_millis(due.saturating_sub(now)))
  }

  pub(crate) fn expired(&self, t: &Timeouts, closing: bool) -> Option<Expired> {
    if self.active.load(Ordering::Acquire) > 0 {
      return None;
    }
    let now = now_ms();
    let head = self.head_start.load(Ordering::Acquire);
    if head > 0 {
      return Timeouts::ms(&t.headers)
        .filter(|d| now >= head + d.as_millis() as u64)
        .map(|_| Expired::Headers);
    }
    if closing {
      return None;
    }
    let ka = Timeouts::ms(&t.keep_alive)?.as_millis() as u64 + t.keep_alive_buffer.load(Ordering::Relaxed) as u64;
    (now >= self.last.load(Ordering::Acquire) + ka).then_some(Expired::KeepAlive)
  }
}

/// Drives one hyper connection until it ends, applying the timers and the server signals.
/// `graceful`: hyper's `graceful_shutdown` (finish the request in flight, then close; an idle
/// connection closes at once).
pub async fn serve<C, G>(conn: C, graceful: G, st: Arc<ConnState>, t: Arc<Timeouts>, life: Arc<Lifecycle>)
where
  C: std::future::Future,
  G: Fn(Pin<&mut C>),
{
  let (mut stop, mut idle_close, mut close_all) = (
    life.stop.subscribe(),
    life.close_idle.subscribe(),
    life.close_all.subscribe(),
  );
  {
    tokio::pin!(conn);
    let mut closing = false;
    if *stop.borrow_and_update() {
      closing = true;
      graceful(conn.as_mut());
    }
    loop {
      let deadline = st.deadline(&t, closing);
      tokio::select! {
        _ = conn.as_mut() => break,
        _ = close_all.changed() => break,
        _ = st.kill.notified() => break,
        _ = stop.changed(), if !closing => {
          closing = true;
          graceful(conn.as_mut());
        }
        _ = idle_close.changed() => {
          if st.active.load(Ordering::Acquire) == 0 {
            closing = true;
            graceful(conn.as_mut());
          }
        }
        _ = st.idle.notified() => {}
        _ = tokio::time::sleep_until(deadline.unwrap_or_else(Instant::now)), if deadline.is_some() => {
          match st.expired(&t, closing) {
            Some(Expired::Headers) => break,
            Some(Expired::KeepAlive) => {
              closing = true;
              graceful(conn.as_mut());
            }
            None => {}
          }
        }
      }
    }
  }
  // Drop `conn` strictly before decrementing `life.live` so AbortGuard -> notify.call(id)
  // happens before on_drained fires.
  life.live.send_modify(|n| *n -= 1);
}
