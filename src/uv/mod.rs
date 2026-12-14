//! RX-21 libuv lane (spike): plain HTTP/1.1 on Node's own event loop. hyper's `http1` connection
//! is polled from libuv callbacks on the V8 thread (`conn.rs`), and the JS dispatch runs on the
//! same stack through `napi_make_callback`: no Tokio worker, no ThreadsafeFunction, no hop.
//! Every `unsafe` block of the lane lives under this module.
//!
//! Behavior matches the Tokio lane (RX-22): disconnect events (the request future drops with the connection, see
//! `Conn::drive`), streamed replies and bodies through the same channels (`crate::stream`, `crate::upload`),
//! `server.close()` / `closeIdleConnections()` / `closeAllConnections()`, and the RX-09 timers, which one shared
//! `uv_timer_t` serves (`Server::rearm`). Native stages: the CORS preflight answers on this thread (`tier0.rs`);
//! static file reads and compression run on the Tokio pool (RX-23, `offload_static` and `compress_reply`).
mod conn;
mod ffi;
mod json;
pub(crate) mod sink;
mod stream;
mod tier0;

use std::{
  cell::{Cell, RefCell},
  future::{poll_fn, Future},
  io,
  os::fd::{FromRawFd, IntoRawFd},
  pin::Pin,
  ptr,
  rc::Rc,
  sync::{
    atomic::{AtomicPtr, Ordering},
    Arc, Mutex,
  },
  task::Poll,
  time::Duration,
};

use http_body_util::Full;
use hyper::{
  body::{Body, Bytes, Incoming},
  header::{HeaderValue, CONNECTION},
  http::request::Parts,
  service::Service,
  Response, StatusCode,
};
use napi::{
  bindgen_prelude::*,
  sys::{self, napi_async_context, napi_env, napi_ref, napi_value},
  threadsafe_function::ThreadsafeFunctionCallMode,
};
use napi_derive::napi;
use tokio::sync::oneshot;

use self::{
  conn::{peer_addr, Conn, ConnWake, Idle},
  ffi::Handle,
  tier0::{AppRefs, NotFound, Routes, Tier0},
};
use crate::{
  conn::{Active, ConnState, Deadline, Timeouts},
  native::{
    cache::{CacheStage, ResponseCache},
    compress::{self, Choice, CompressSpec, Compressor, Plan},
    cors::CorsSpec,
    rate_limit::RateLimiter,
    static_files::{StaticSpec, StaticStage},
    Inline, Stage,
  },
  panic,
  raw_stream::StreamHandoff,
  request::{AbortGuard, AbortNotify, AbortSlot, Outcome, Reply, Request, RequestBody, DISPATCH_STRIDE},
  server::{
    bind, build, build_parts, guarded, left, plain, refuse_method, run_stages, runtime, stream_or_handoff, ListenInfo,
    Native, Notify, ResBody, StreamFlags, JS_DISPATCHES,
  },
  upgrade,
  upload::PREFETCH,
};

type ResFuture = Pin<Box<dyn Future<Output = io::Result<Response<ResBody>>>>>;

/// Wakes from outside a connection's own poll: queued here, drained on the loop by one `uv_async`.
#[derive(Default)]
pub struct WakeQueue {
  pending: Mutex<Vec<Arc<ConnWake>>>,
  /// The `uv_async_t`; null once the server has finished.
  handle: AtomicPtr<Handle>,
}

impl WakeQueue {
  pub fn push(&self, w: Arc<ConnWake>) {
    let mut pending = panic::lock(&self.pending);
    let h = self.handle.load(Ordering::Acquire);
    // A finished server drains nothing: a wake queued now (a pool task ending after close) would hold its
    // ConnWake, which holds this queue, forever.
    if h.is_null() {
      return;
    }
    pending.push(w);
    // SAFETY: the handle is closed only after `handle` is nulled under this lock.
    unsafe { ffi::uv_async_send(h) };
  }
}

/// `catch_unwind` for libuv callbacks. They run on the V8 thread, so a caught panic also clears that thread's
/// panic mark: otherwise the next ordinary native error would be reported as `ERR_RX_PANIC`.
pub(crate) fn contain<R>(f: impl FnOnce() -> R) -> std::thread::Result<R> {
  let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(f));
  if r.is_err() {
    crate::panic::take_panic();
  }
  r
}

extern "C" fn on_async(h: *mut Handle) {
  // SAFETY: data is the Arc<WakeQueue> leaked by Server::start, released in on_async_closed.
  let queue = unsafe { &*ffi::uv_handle_get_data(h).cast::<WakeQueue>() };
  let woken = std::mem::take(&mut *panic::lock(&queue.pending));
  for w in woken {
    let conn = w.conn();
    if !conn.is_null() {
      // SAFETY: the pointer is nulled before the connection is freed, on this thread.
      if contain(|| unsafe { (*conn).drive() }).is_err() {
        // SAFETY: as above; a panic ends only this connection.
        unsafe { (*conn).close() };
      }
    }
  }
}

extern "C" fn on_async_closed(h: *mut Handle) {
  // A panic here would unwind into libuv; the hook has logged it, and a leaked handle is the worst outcome.
  let _ = contain(|| {
    // SAFETY: the Arc leaked by Server::start; the handle memory came from ffi::alloc.
    unsafe {
      drop(Arc::from_raw(ffi::uv_handle_get_data(h).cast::<WakeQueue>()));
      ffi::free(h, ffi::uv_handle_size(ffi::UV_ASYNC));
    }
  });
}

/// One listening server. Lives on the loop thread; connections and the listener hold an `Rc`.
pub struct Server {
  env: napi_env,
  ctx: napi_async_context,
  handler: napi_ref,
  /// RX-18: the JS entry for upgrade requests (null until a server listener asks for them).
  upgrade: Cell<napi_ref>,
  /// A library took over the `'request'` event (socket.io's engine.io): Tier 0 must not answer for the app.
  bypass_tier0: Cell<bool>,
  abort_notify: RefCell<Option<Arc<AbortNotify>>>,
  lp: *mut std::ffi::c_void,
  listener: Cell<*mut Handle>,
  conns: RefCell<Vec<*const Conn>>,
  listener_closed: Cell<bool>,
  finished: Cell<bool>,
  drained: RefCell<Vec<Notify>>,
  queue: Arc<WakeQueue>,
  tier0: Tier0,
  /// RX-03 stages with I/O or CPU work (static, compression): they run on the Tokio pool (RX-23).
  native: Arc<Native>,
  timeouts: Arc<Timeouts>,
  /// One unref'd `uv_timer_t` for every connection's RX-09 timers; its data is a plain pointer to this server.
  timer: Cell<*mut Handle>,
  /// When the timer is due to fire (None: stopped).
  armed: Cell<Option<std::time::Instant>>,
}

impl Server {
  pub fn queue(&self) -> &Arc<WakeQueue> {
    &self.queue
  }

  pub fn add(&self, c: *const Conn) {
    self.conns.borrow_mut().push(c);
    // SAFETY: the connection is live until its close callback, after `remove`.
    if let Some(d) = unsafe { (*c).deadline(&self.timeouts) } {
      self.arm(d); // its head deadline; `arm` only moves the timer earlier
    }
  }

  pub fn remove(&self, c: *const Conn) {
    self.conns.borrow_mut().retain(|&p| !ptr::eq(p, c));
    if self.conns.borrow().is_empty() {
      self.rearm();
    }
  }

  /// Points the timer at the earliest deadline of any connection (no connection: stops it).
  pub fn rearm(&self) {
    let next = (self.conns.borrow().iter())
      // SAFETY: connections are freed only in their close callback, after `remove`, on this thread.
      .filter_map(|&c| unsafe { (*c).deadline(&self.timeouts) })
      .min();
    self.armed.set(None);
    match next {
      Some(d) => self.arm(d),
      // SAFETY: the timer is live while stored in `timer`.
      None if !self.timer.get().is_null() => drop(unsafe { ffi::uv_timer_stop(self.timer.get()) }),
      None => {}
    };
  }

  /// A connection has a deadline `after` from now: moves the timer up to it unless it fires earlier already.
  /// Activity only pushes a deadline later, so the timer need not follow it: an early tick finds nothing expired.
  pub fn arm(&self, after: Duration) {
    let (t, due) = (self.timer.get(), std::time::Instant::now() + after);
    if t.is_null() || self.armed.get().is_some_and(|a| a <= due) {
      return;
    }
    self.armed.set(Some(due));
    // SAFETY: the timer is live while stored in `timer`.
    unsafe { ffi::uv_timer_start(t, on_timer, after.as_millis() as u64 + 1, 0) };
  }

  /// `closeIdleConnections()`.
  fn close_idle(&self) {
    let conns: Vec<_> = self.conns.borrow().clone();
    // SAFETY: as in `rearm`.
    conns.into_iter().for_each(|c| unsafe { (*c).shutdown_if_idle() });
  }

  /// After `close()`: once the listener and every connection are gone, release the loop and tell JS.
  pub fn check_drained(&self) {
    if !self.listener_closed.get() || !self.conns.borrow().is_empty() || self.finished.replace(true) {
      return;
    }
    let timer = self.timer.replace(ptr::null_mut());
    if !timer.is_null() {
      // SAFETY: the timer is live; its close callback frees it.
      unsafe {
        ffi::uv_timer_stop(timer);
        ffi::uv_close(timer, on_timer_closed);
      }
    }
    let stale = {
      let mut pending = panic::lock(&self.queue.pending);
      let h = self.queue.handle.swap(ptr::null_mut(), Ordering::AcqRel);
      // SAFETY: the async handle is live; its close callback frees it.
      unsafe { ffi::uv_close(h, on_async_closed) };
      std::mem::take(&mut *pending) // libuv cancels the pending on_async: drop these wakes here
    };
    drop(stale);
    // SAFETY: env is valid on the loop thread, which is where close callbacks run.
    *self.abort_notify.borrow_mut() = None;
    unsafe {
      sys::napi_delete_reference(self.env, self.handler);
      if !self.upgrade.get().is_null() {
        sys::napi_delete_reference(self.env, self.upgrade.replace(ptr::null_mut()));
      }
      sys::napi_async_destroy(self.env, self.ctx);
    }
    for cb in self.drained.borrow_mut().drain(..) {
      cb.call((), ThreadsafeFunctionCallMode::NonBlocking);
    }
  }

  /// Calls the JS dispatch with the request, on this stack. False: it could not run.
  fn call_js(&self, request: Request) -> bool {
    self.call(self.handler, request)
  }

  /// RX-18: calls the JS upgrade entry. False: there is none, or it could not run.
  fn call_upgrade(&self, request: Request) -> bool {
    let entry = self.upgrade.get();
    !entry.is_null() && self.call(entry, request)
  }

  fn call(&self, handler: napi_ref, request: Request) -> bool {
    JS_DISPATCHES.fetch_add(1, Ordering::Relaxed);
    let env = self.env;
    // SAFETY: we are on the loop (V8) thread inside a libuv callback, as napi_make_callback requires.
    unsafe {
      let mut scope = ptr::null_mut();
      sys::napi_open_handle_scope(env, &mut scope);
      // RX-27: the method code, the url and the header-name bloom ride along as arguments (no getter calls).
      // The upgrade entry (RX-18) takes the same arguments.
      let (mut args, mut func, mut recv) = ([ptr::null_mut(); DISPATCH_STRIDE], ptr::null_mut(), ptr::null_mut());
      let ok = request.into_dispatch_values(env).map(|v| args = v).is_ok()
        && sys::napi_get_reference_value(env, handler, &mut func) == sys::Status::napi_ok
        && sys::napi_get_global(env, &mut recv) == sys::Status::napi_ok;
      if ok {
        let mut out: napi_value = ptr::null_mut();
        let st = sys::napi_make_callback(env, self.ctx, recv, func, DISPATCH_STRIDE, args.as_ptr(), &mut out);
        if st == sys::Status::napi_pending_exception {
          let mut err = ptr::null_mut();
          sys::napi_get_and_clear_last_exception(env, &mut err);
          sys::napi_fatal_exception(env, err);
        }
      }
      sys::napi_close_handle_scope(env, scope);
      ok
    }
  }

  fn close_listener(&self) {
    let l = self.listener.replace(ptr::null_mut());
    if !l.is_null() {
      // SAFETY: the listener is live; on_listener_closed frees it.
      unsafe { ffi::uv_close(l, on_listener_closed) };
    }
  }

  fn close(self: &Rc<Self>) {
    self.close_listener();
    let conns: Vec<_> = self.conns.borrow().clone();
    for c in conns {
      // SAFETY: connections are freed only in their close callback, on this thread.
      unsafe { (*c).shutdown() };
    }
  }
}

/// The env is going away (a worker thread died or exited, RX-28): no JS runs from here on. Closes every handle and
/// runs the loop until libuv has called each close callback, or Node aborts on `uv_loop_close` with open handles.
fn teardown(server: &Rc<Server>) {
  *server.abort_notify.borrow_mut() = None;
  server.close_listener();
  let conns: Vec<_> = server.conns.borrow().clone();
  // SAFETY: connections are freed only in their close callback, on this thread.
  conns.into_iter().for_each(|c| unsafe { (*c).close() });
  // Each pass runs the close callbacks of the last one; the last pass closes the timer and the wake handle.
  for _ in 0..4 {
    // SAFETY: the loop is live and not running: Node runs cleanup hooks after the loop has ended.
    unsafe { ffi::uv_run(server.lp.cast(), ffi::UV_RUN_NOWAIT) };
    if server.finished.get() {
      break;
    }
  }
  // SAFETY: as above; one more pass for the close callbacks `check_drained` just queued.
  unsafe { ffi::uv_run(server.lp.cast(), ffi::UV_RUN_NOWAIT) };
}

extern "C" fn on_timer(h: *mut Handle) {
  let _ = contain(|| {
    // SAFETY: data is the server that owns this timer; the timer is closed before the server is finished.
    let server = unsafe { &*ffi::uv_handle_get_data(h).cast::<Server>() };
    server.armed.set(None);
    let conns: Vec<_> = server.conns.borrow().clone();
    // SAFETY: as in `rearm`.
    conns.into_iter().for_each(|c| unsafe { (*c).expire(&server.timeouts) });
    server.rearm();
  });
}

extern "C" fn on_timer_closed(h: *mut Handle) {
  // SAFETY: allocated by start() with this size. Freeing cannot panic.
  let _ = contain(|| unsafe { ffi::free(h, ffi::uv_handle_size(ffi::UV_TIMER)) });
}

extern "C" fn on_listener_closed(h: *mut Handle) {
  let _ = contain(|| {
    // SAFETY: the Rc leaked by listen(); the handle memory came from ffi::alloc.
    let server = unsafe {
      let server = Rc::from_raw(ffi::uv_handle_get_data(h).cast::<Server>());
      ffi::free(h, ffi::uv_handle_size(ffi::UV_TCP));
      server
    };
    server.listener_closed.set(true);
    server.check_drained();
  });
}

extern "C" fn on_connection(h: *mut Handle, status: i32) {
  let _ = contain(|| {
    if status < 0 {
      return;
    }
    // SAFETY: data is the Rc leaked by listen(), alive while the listener is.
    let server = unsafe {
      let p = ffi::uv_handle_get_data(h).cast::<Server>();
      Rc::increment_strong_count(p);
      Rc::from_raw(p)
    };
    // SAFETY: fresh zeroed handle of libuv's size; on failure it goes through uv_close.
    unsafe {
      let size = ffi::uv_handle_size(ffi::UV_TCP);
      let tcp = ffi::alloc(size);
      if ffi::uv_tcp_init(server.lp, tcp) < 0 {
        ffi::free(tcp, size);
      } else if ffi::uv_accept(h, tcp) < 0 {
        ffi::uv_close(tcp, on_refused);
      } else {
        ffi::uv_tcp_nodelay(tcp, 1);
        Conn::start(&server, tcp, peer_addr(tcp));
      }
    }
  });
}

extern "C" fn on_refused(h: *mut Handle) {
  // SAFETY: allocated by on_connection with this size. Freeing cannot panic; the guard is for the contract.
  let _ = contain(|| unsafe { ffi::free(h, ffi::uv_handle_size(ffi::UV_TCP)) });
}

/// hyper's service: one JS dispatch per request.
pub struct Svc(Rc<Cx>);

/// What a request needs from its connection. One `Rc` per request, not one clone per field.
struct Cx {
  server: Rc<Server>,
  peer: std::net::SocketAddr,
  st: Arc<ConnState>,
  idle: Rc<Idle>,
  handoff: Rc<RefCell<Option<crate::raw_stream::StreamHandoff>>>,
}

impl Svc {
  pub fn new(
    server: Rc<Server>,
    peer: std::net::SocketAddr,
    st: Arc<ConnState>,
    idle: Rc<Idle>,
    handoff: Rc<RefCell<Option<crate::raw_stream::StreamHandoff>>>,
  ) -> Self {
    Self(Rc::new(Cx {
      server,
      peer,
      st,
      idle,
      handoff,
    }))
  }
}

impl Service<hyper::Request<Incoming>> for Svc {
  type Response = Response<ResBody>;
  type Error = io::Error;
  type Future = ResFuture;

  /// A panic while serving one request answers that client with 500 and the lane carries on (as the Tokio lane).
  fn call(&self, req: hyper::Request<Incoming>) -> ResFuture {
    let (parts, body) = req.into_parts();
    Box::pin(guarded(handle(self.0.clone(), Box::new(parts), body)))
  }
}

/// Replies that need no JS: Tier 0 (not once a library owns `'request'`), then the inline native stages.
fn answer_without_js(server: &Server, parts: &Parts, ip: std::net::IpAddr) -> Option<Response<Full<Bytes>>> {
  let tier0 = if server.bypass_tier0.get() {
    None
  } else {
    server.tier0.answer(parts)
  };
  tier0.or_else(|| server.native.answer_inline(parts, ip))
}

async fn handle(cx: Rc<Cx>, parts: Box<Parts>, body: Incoming) -> io::Result<Response<ResBody>> {
  let Cx {
    server,
    peer,
    st,
    idle,
    handoff,
  } = &*cx;
  let active = Active::new(st);
  #[cfg(feature = "test-hooks")]
  panic::fire_connection();
  if let Some(res) = refuse_method(&parts) {
    return Ok(left(res));
  }
  if !server.upgrade.get().is_null() && upgrade::is_upgrade(&parts) {
    return Box::pin(serve_upgrade(server, handoff, active, parts, *peer)).await;
  }
  if let Some(res) = answer_without_js(server, &parts, peer.ip()) {
    return Ok(left(res));
  }
  let choice = server.native.compressor().map(|_| Compressor::choose(&parts));
  let (is_h11, req_close, head_req) = StreamFlags::from_parts(&parts);
  // This future is one allocation per request: it must stay under malloc's thread-cache limit (1032 bytes on
  // glibc), or every request pays a slower malloc and free (-3% hello at one core). So the request head (176 bytes,
  // and a copy for each move across an await) lives in a box, and the rare paths are boxed futures.
  let (parts, native_miss) = if server.native.may_serve_static(&parts) {
    match Box::pin(offload_static(&server.native, parts)).await {
      Ok(res) => return Ok(left(res)),
      Err(unanswered) => unanswered,
    }
  } else {
    (parts, 0)
  };
  let body = if body.is_end_stream() {
    RequestBody::empty()
  } else {
    Box::pin(take_body(st, idle, server.timeouts.request(), body)).await?
  };
  if let Some(res) = server.native.answer_with_body(&parts, &body) {
    return Ok(left(res));
  }
  if let Some(res) = server.json_reply(&parts, &body, *peer) {
    return Ok(left(res));
  }
  let (tx, rx) = oneshot::channel();
  let mut guard = AbortGuard {
    slot: Arc::new(Mutex::new(AbortSlot::new(server.abort_notify.borrow().clone()))),
    armed: true,
    _active: active,
  };
  let req = Request::new(*parts, body, *peer, Vec::new(), tx, guard.slot.clone(), native_miss);
  if !server.call_js(req) {
    guard.armed = false;
    return Ok(left(plain(StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error")));
  }
  let outcome = match rx.await {
    Ok(Outcome::Stream(head, rx)) => {
      let flags = StreamFlags::new(is_h11, req_close, head_req, idle.streamed.take());
      match stream_or_handoff(&server.native, &choice, flags, head, rx, guard) {
        Ok(h) => {
          *handoff.borrow_mut() = Some(h);
          return Err(io::Error::other("raw-stream-handoff"));
        }
        Err(res) => return Ok(res),
      }
    }
    other => other,
  };
  guard.armed = false;
  let mut res = match outcome {
    Ok(Outcome::Reply(reply)) if reply.compress && server.native.compressor().is_some() => {
      Box::pin(compress_reply(&server.native, choice, reply)).await
    }
    Ok(Outcome::Reply(reply)) => build(reply),
    // An Err makes hyper drop the connection, as socket.destroy() does in Node.
    Ok(Outcome::Destroy) => return Err(io::Error::new(io::ErrorKind::ConnectionAborted, "socket destroyed")),
    _ => plain(StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error"),
  };
  // The handler answered before the client finished its upload: say the connection ends, as Node does. The lane
  // then half-closes and discards the rest of the upload (`Conn::begin_linger`).
  if idle.streamed.take() && AbortSlot::body_open(&guard.slot) {
    res.headers_mut().insert(CONNECTION, HeaderValue::from_static("close"));
  }
  Ok(left(res))
}

/// RX-18: JS gets the request for its `upgrade` event; if it takes the socket, the connection leaves hyper.
async fn serve_upgrade(
  server: &Server,
  handoff: &RefCell<Option<StreamHandoff>>,
  active: Active,
  parts: Box<Parts>,
  peer: std::net::SocketAddr,
) -> io::Result<Response<ResBody>> {
  let notify = server.abort_notify.borrow().clone();
  let (request, rx, mut guard) = upgrade::request(*parts, peer, active, notify);
  if !server.call_upgrade(request) {
    guard.armed = false;
    return Ok(left(plain(StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error")));
  }
  Err(upgrade::handoff(rx.await, guard, |h| *handoff.borrow_mut() = Some(h)))
}

/// The body JS gets. What has already arrived (a small POST sent in one go) goes whole, so `req` reads it with no
/// hop. Otherwise the frames read so far and the rest stream through `Upload`, bounded by `requestTimeout`: the
/// handler runs before the body ends, as in Node. `Conn::drive` ends the wait once only I/O could move it.
async fn take_body(
  st: &Arc<ConnState>,
  idle: &Idle,
  limit: Option<Duration>,
  mut body: Incoming,
) -> io::Result<RequestBody> {
  let mut out = RequestBody::empty();
  let (mut frames, mut size, mut end) = (Vec::new(), 0, false);
  let read = poll_fn(|cx| loop {
    match Pin::new(&mut body).poll_frame(cx) {
      Poll::Ready(None) => {
        end = true;
        return Poll::Ready(Ok(()));
      }
      Poll::Ready(Some(Ok(frame))) => {
        if let Ok(data) = frame.into_data() {
          size += data.len();
          frames.push(data);
        }
        if size >= PREFETCH {
          return Poll::Ready(Ok(()));
        }
      }
      Poll::Ready(Some(Err(e))) => return Poll::Ready(Err(e)),
      Poll::Pending if idle.wait() => return Poll::Ready(Ok(())),
      Poll::Pending => return Poll::Pending,
    }
  })
  .await;
  idle.done();
  // The client left before the handler could run: nobody to tell. An Err ends the connection.
  read.map_err(|e| io::Error::new(io::ErrorKind::ConnectionAborted, e))?;
  if end || body.is_end_stream() {
    out.buffered = match frames.len() {
      0 => None,
      1 => frames.pop(),
      _ => Some(frames.concat().into()),
    }
    .filter(|b| !b.is_empty());
  } else {
    out.stream = Some(body);
    idle.streamed.set(true);
    out.prefix = frames;
    out.deadline = limit.map(|d| Deadline {
      at: tokio::time::Instant::now() + d,
      conn: st.clone(),
    });
  }
  Ok(out)
}

/// RX-23: the static stages (file reads, and compression of what they serve) run on the Tokio pool; the V8
/// thread only polls the join handle, and the waker comes back through the connection's wake queue.
/// Err: no stage answered. The request comes back with the bitmask of static misses. Call it only when
/// `may_serve_static` says a stage could answer.
async fn offload_static(
  native: &Arc<Native>,
  parts: Box<Parts>,
) -> std::result::Result<Response<Full<Bytes>>, (Box<Parts>, u32)> {
  let native = native.clone();
  let job = runtime().spawn(async move {
    let out = run_stages(&native, &parts).await;
    (parts, out)
  });
  match job.await {
    Ok((_, Ok(res))) => Ok(res),
    Ok((parts, Err(miss))) => Err((parts, miss)),
    // The task panicked (the hook has logged it): this request fails, the connection and the lane carry on.
    Err(_) => Ok(plain(StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error")),
  }
}

/// A JS reply that passed the `compression()` layer: the decision runs here, the encoding on the Tokio pool.
async fn compress_reply(native: &Native, choice: Option<Choice>, reply: Reply) -> Response<Full<Bytes>> {
  let Some((c, choice)) = native.compressor().filter(|_| reply.compress).zip(choice.as_ref()) else {
    return build(reply);
  };
  let (head, body) = build_parts(reply);
  match c.plan(head, body, choice) {
    Plan::Plain(head, body) => Response::from_parts(head, Full::new(body)),
    Plan::Encode(head, body, enc) => {
      match runtime().spawn_blocking(move || compress::encode(enc, &body)).await {
        Ok(out) => Response::from_parts(head, Full::new(out)),
        // The encoder panicked: the head already says br/gzip, so fail the request instead of a corrupt 200.
        Err(_) => plain(StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error"),
      }
    }
  }
}

/// Test-only lane (chosen by `lib/express.js`, not a user option): same JS surface as `RustServer`.
/// It owns `handler`; each started `Server` takes its own reference, so neither deletes the other's.
#[napi(custom_finalize)]
pub struct UvServer {
  handler: napi_ref,
  abort_notify: Option<Arc<AbortNotify>>,
  server: Option<Rc<Server>>,
  /// Filled by `addCors` / `setTier0` before `listen()`, which hands it to the `Server`.
  tier0: Tier0,
  native: Native,
  /// RX-25: see `RustServer::lowering`.
  lowering: Arc<std::sync::atomic::AtomicBool>,
  timeouts: Arc<Timeouts>,
}

#[napi]
impl UvServer {
  #[napi(constructor, catch_unwind)]
  pub fn new() -> Self {
    Self {
      handler: ptr::null_mut(),
      abort_notify: None,
      server: None,
      tier0: Tier0::default(),
      native: Native::default(),
      lowering: Arc::new(std::sync::atomic::AtomicBool::new(true)),
      timeouts: Arc::default(),
    }
  }

  /// The JS dispatch every request goes to (the Express shim's single entry point).
  #[napi(catch_unwind)]
  pub fn set_fallback(&mut self, env: Env, handler: Function<'_>) -> Result<()> {
    self.release(env.raw());
    // SAFETY: handler is a live function value of this env.
    unsafe {
      let value = ToNapiValue::to_napi_value(env.raw(), handler)?;
      check(sys::napi_create_reference(env.raw(), value, 1, &mut self.handler))
    }
  }

  /// Registers the shared weak abort handler notified with the watched request id on disconnect.
  #[napi(catch_unwind, ts_args_type = "handler: (id: number) => void")]
  pub fn set_abort_handler(&mut self, handler: AbortNotify) {
    let notify = Some(Arc::new(handler));
    if let Some(s) = &self.server {
      *s.abort_notify.borrow_mut() = notify.clone();
    }
    self.abort_notify = notify;
  }

  /// RX-18: the JS entry for `Connection: upgrade` requests. Call it once the server listens.
  #[napi(catch_unwind)]
  pub fn set_upgrade(&self, env: Env, handler: Function<'_>) -> Result<()> {
    let Some(server) = &self.server else {
      return Ok(());
    };
    if server.finished.get() {
      return Ok(()); // drained: nothing would delete the reference
    }
    let mut own = ptr::null_mut();
    // SAFETY: handler is a live function value of this env; the server deletes the reference when it finishes.
    unsafe {
      let value = ToNapiValue::to_napi_value(env.raw(), handler)?;
      check(sys::napi_create_reference(env.raw(), value, 1, &mut own))?;
      let old = server.upgrade.replace(own);
      if !old.is_null() {
        sys::napi_delete_reference(env.raw(), old);
      }
    }
    Ok(())
  }

  /// Another listener took the server's `'request'` event: JS must see every request (no Tier 0 answers).
  #[napi(catch_unwind)]
  pub fn bypass_tier0(&self) {
    if let Some(server) = &self.server {
      server.bypass_tier0.set(true);
    }
  }

  /// A leading `cors()` layer: its preflight is answered without JS.
  #[napi(catch_unwind)]
  pub fn add_cors(&mut self, spec: CorsSpec) {
    self.native.stages.push(Stage::Cors(spec.clone())); // a static hit behind it carries the CORS headers
    self.tier0.cors.get_or_insert(spec); // the first leading cors() layer answers, as in Express
  }

  /// Appends a native `express.static` stage (RX-23: its file reads run on the Tokio pool).
  #[napi(catch_unwind)]
  pub fn add_static(&mut self, spec: StaticSpec) {
    self.native.stages.push(Stage::Static(StaticStage::new(spec)));
  }

  /// Appends a native `compression()` stage (RX-23: the encoding runs on the Tokio pool).
  #[napi(catch_unwind)]
  pub fn add_compress(&mut self, spec: CompressSpec) {
    self.native.stages.push(Stage::Compress(Compressor::new(spec)));
  }

  /// Appends a native `express.rateLimit()` stage (RX-19): it answers on the V8 thread, before the stages above.
  #[napi(catch_unwind)]
  pub fn add_rate_limit(&mut self, limiter: &RateLimiter, message: String, etag: String) -> Result<()> {
    self.native.add_rate_limit(limiter, &message, &etag)
  }

  /// Appends a native `express.cache()` stage (RX-19).
  #[napi(catch_unwind)]
  pub fn add_cache(&mut self, cache: &ResponseCache) {
    self.native.inline.push(Inline::Cache(CacheStage::new(cache)));
  }

  /// `ext\ttype` lines; native static responses use them for Content-Type.
  #[napi(catch_unwind)]
  pub fn set_mime_types(&mut self, table: String) {
    self.native.set_mime_types(&table);
  }

  /// Mirrors `app.enabled('x-powered-by')` on native static responses.
  #[napi(catch_unwind)]
  pub fn set_powered_by(&mut self, on: bool) {
    self.native.powered_by = on;
  }

  /// RX-25: see `RustServer::set_lowered`.
  #[napi(catch_unwind)]
  pub fn set_lowered(&mut self, spec: crate::lower::LowerSpec) -> u32 {
    self.native.set_lowered(&spec, self.lowering.clone())
  }

  /// RX-25: see `RustServer::set_lowering`.
  #[napi(catch_unwind)]
  pub fn set_lowering(&self, on: bool) {
    self.lowering.store(on, std::sync::atomic::Ordering::Relaxed);
  }

  // Older binaries expect an immediate string and cannot resume after a deferred log.
  #[napi(catch_unwind, skip_typescript)]
  pub fn set_stock_route(&mut self, path: String, source: String, lines: String) -> bool {
    self.native.set_stack_route(path, source, lines)
  }

  // Internal agreement with lib/native.js. The registered parser asks for buffered JSON only.
  #[napi(catch_unwind, skip_typescript)]
  pub fn set_json_route(&mut self, method: String, path: String, limit: u32, source: String) -> bool {
    self.native.set_json_route(method, path, limit, source)
  }

  #[napi(catch_unwind, skip_typescript)]
  pub fn set_stack_route(&mut self, path: String, source: String, lines: String) -> bool {
    self.native.set_stack_route(path, source, lines)
  }

  /// Tier 0 needs the live app: its `router` and `settings` (read per answer, see `tier0.rs`).
  /// `paths`: the route paths when the app holds only simple routes, which enables the native 404.
  #[napi(catch_unwind)]
  pub fn set_tier0(
    &mut self,
    env: Env,
    router: Object<'_>,
    settings: Object<'_>,
    paths: Option<Vec<String>>,
  ) -> Result<()> {
    // SAFETY: both are live objects of this env.
    let app = unsafe {
      let (r, s) = (
        ToNapiValue::to_napi_value(env.raw(), router)?,
        ToNapiValue::to_napi_value(env.raw(), settings)?,
      );
      AppRefs::new(env.raw(), r, s).ok_or_else(|| Error::from_reason("cannot reference the app"))?
    };
    let layers = app
      .read()
      .ok_or_else(|| Error::from_reason("cannot read the app router"))?
      .0;
    self.tier0.not_found = paths.map(|paths| {
      let mut routes = Routes::default();
      paths.iter().for_each(|p| routes.insert(p));
      NotFound { routes, layers }
    });
    self.tier0.app = Some(app);
    Ok(())
  }

  /// Drops this object's reference to the JS dispatch (a strong root to the whole app).
  fn release(&mut self, env: napi_env) {
    if !self.handler.is_null() {
      // SAFETY: a reference this object created in `env`; nulled so it is deleted once.
      unsafe { sys::napi_delete_reference(env, self.handler) };
      self.handler = ptr::null_mut();
    }
  }

  /// Binds synchronously (like the Tokio lane) and adopts the socket into libuv.
  #[napi(catch_unwind)]
  pub fn listen(&mut self, env: Env, port: u32, host: Option<String>, reuse_port: Option<bool>) -> Result<ListenInfo> {
    if self.server.is_some() || self.handler.is_null() {
      return Err(Error::from_reason("already listening or no handler"));
    }
    let port = u16::try_from(port).map_err(|_| Error::from_reason(format!("port out of range: {port}")))?;
    let std_listener = bind(host.as_deref(), port, reuse_port.unwrap_or(false))?;
    let local = std_listener.local_addr()?;
    // The server gets its own reference to the dispatch and deletes it when it finishes.
    let mut value = ptr::null_mut();
    let mut own = ptr::null_mut();
    // SAFETY: self.handler is a live reference of this env.
    unsafe {
      check(sys::napi_get_reference_value(env.raw(), self.handler, &mut value))?;
      check(sys::napi_create_reference(env.raw(), value, 1, &mut own))?;
    }
    let native = Arc::new(std::mem::take(&mut self.native));
    let server = start(
      env.raw(),
      own,
      self.abort_notify.take(),
      std_listener,
      std::mem::take(&mut self.tier0),
      native,
      self.timeouts.clone(),
    )?;
    env.add_env_cleanup_hook(Rc::downgrade(&server), |weak| {
      if let Some(server) = weak.upgrade() {
        teardown(&server);
      }
    })?;
    self.server = Some(server);
    Ok(ListenInfo {
      address: local.ip().to_string(),
      family: if local.is_ipv6() { "IPv6" } else { "IPv4" }.to_owned(),
      port: local.port() as u32,
    })
  }

  /// `server.ref()` / `server.unref()`: whether the listener keeps the event loop alive.
  #[napi(catch_unwind)]
  pub fn set_ref(&self, on: bool) {
    let l = self.server.as_ref().map_or(ptr::null_mut(), |s| s.listener.get());
    if !l.is_null() {
      // SAFETY: the listener is live while stored in `listener`.
      unsafe {
        if on {
          ffi::uv_ref(l)
        } else {
          ffi::uv_unref(l)
        }
      };
    }
  }

  /// Stops accepting; idle connections close now, busy ones after their response.
  #[napi(catch_unwind)]
  pub fn close(&mut self, env: Env) {
    self.abort_notify = None;
    if let Some(s) = &self.server {
      s.close();
    }
    // A closed (or never started, e.g. EADDRINUSE) server must not keep the app alive.
    self.release(env.raw());
  }

  /// Calls `cb` once every connection has finished after `close()` (at once if never listening).
  #[napi(catch_unwind)]
  pub fn on_drained(&self, cb: Notify) {
    match &self.server {
      Some(s) if !s.finished.get() => s.drained.borrow_mut().push(cb),
      _ => {
        cb.call((), ThreadsafeFunctionCallMode::NonBlocking);
      }
    }
  }

  /// Drops every connection, in-flight requests included.
  #[napi(catch_unwind)]
  pub fn close_all_connections(&self) {
    if let Some(s) = &self.server {
      let conns: Vec<_> = s.conns.borrow().clone();
      // SAFETY: connections are freed only in their close callback, on this thread.
      conns.into_iter().for_each(|c| unsafe { (*c).close() });
    }
  }

  /// `server.closeIdleConnections()`: closes keep-alive connections with no request in flight.
  #[napi(catch_unwind)]
  pub fn close_idle_connections(&self) {
    if let Some(s) = &self.server {
      s.close_idle();
    }
  }

  /// Node's `keepAliveTimeout`, `keepAliveTimeoutBuffer`, `headersTimeout`, `requestTimeout` (ms, 0 = off).
  /// Applies to open connections too.
  #[napi(catch_unwind)]
  pub fn set_timeout_ms(&self, name: String, ms: u32) -> Result<()> {
    if !self.timeouts.set(&name, ms) {
      return Err(Error::from_reason(format!("unknown timeout {name}")));
    }
    if let Some(s) = &self.server {
      s.rearm();
    }
    Ok(())
  }
}

impl ObjectFinalize for UvServer {
  fn finalize(mut self, env: Env) -> Result<()> {
    self.release(env.raw());
    Ok(())
  }
}

fn check(status: sys::napi_status) -> Result<()> {
  if status == sys::Status::napi_ok {
    Ok(())
  } else {
    Err(Error::from_reason(format!("napi call failed: {status}")))
  }
}

/// Registers the listening socket and the wake handle on Node's loop.
fn start(
  env: napi_env,
  handler: napi_ref,
  abort_notify: Option<Arc<AbortNotify>>,
  std_listener: std::net::TcpListener,
  tier0: Tier0,
  native: Arc<Native>,
  timeouts: Arc<Timeouts>,
) -> Result<Rc<Server>> {
  // SAFETY: loop-thread FFI; every handle is zeroed memory of libuv's own size, freed in its close callback.
  unsafe {
    let (mut lp, mut name, mut ctx) = (ptr::null_mut(), ptr::null_mut(), ptr::null_mut());
    let early = check(sys::napi_get_uv_event_loop(env, &mut lp))
      .and_then(|()| {
        check(sys::napi_create_string_utf8(
          env,
          c"express-rs.uv".as_ptr(),
          -1,
          &mut name,
        ))
      })
      .and_then(|()| check(sys::napi_async_init(env, ptr::null_mut(), name, &mut ctx)));
    if let Err(e) = early {
      // No Server owns `handler` yet: delete it here (it is this call's own reference).
      sys::napi_delete_reference(env, handler);
      return Err(e);
    }

    let queue = Arc::new(WakeQueue::default());
    let a = ffi::alloc(ffi::uv_handle_size(ffi::UV_ASYNC));
    if ffi::uv_async_init(lp.cast(), a, on_async) < 0 {
      ffi::free(a, ffi::uv_handle_size(ffi::UV_ASYNC));
      sys::napi_async_destroy(env, ctx);
      sys::napi_delete_reference(env, handler);
      return Err(Error::from_reason("uv_async_init failed"));
    }
    ffi::uv_handle_set_data(a, Arc::into_raw(queue.clone()).cast_mut().cast());
    ffi::uv_unref(a); // wakes alone never keep the process alive
    queue.handle.store(a, Ordering::Release);

    let server = Rc::new(Server {
      env,
      ctx,
      handler,
      upgrade: Cell::new(ptr::null_mut()),
      bypass_tier0: Cell::new(false),
      abort_notify: RefCell::new(abort_notify),
      lp: lp.cast(),
      listener: Cell::new(ptr::null_mut()),
      conns: RefCell::new(Vec::new()),
      listener_closed: Cell::new(false),
      finished: Cell::new(false),
      drained: RefCell::new(Vec::new()),
      queue,
      tier0,
      native,
      timeouts,
      timer: Cell::new(ptr::null_mut()),
      armed: Cell::new(None),
    });
    let timer = ffi::alloc(ffi::uv_handle_size(ffi::UV_TIMER));
    if ffi::uv_timer_init(lp.cast(), timer) < 0 {
      ffi::free(timer, ffi::uv_handle_size(ffi::UV_TIMER));
    } else {
      ffi::uv_handle_set_data(timer, Rc::as_ptr(&server).cast_mut().cast());
      ffi::uv_unref(timer); // timers alone never keep the process alive
      server.timer.set(timer);
    }
    let l = ffi::alloc(ffi::uv_handle_size(ffi::UV_TCP));
    ffi::uv_handle_set_data(l, Rc::into_raw(server.clone()).cast_mut().cast());
    server.listener.set(l);
    let rc = ffi::uv_tcp_init(lp.cast(), l);
    if rc >= 0 {
      let rc = adopt(l, std_listener);
      if rc < 0 {
        server.close();
        return Err(Error::from_reason(ffi::error(rc).to_string()));
      }
    } else {
      // never initialised: libuv does not know the handle
      drop(Rc::from_raw(ffi::uv_handle_get_data(l).cast::<Server>()));
      ffi::free(l, ffi::uv_handle_size(ffi::UV_TCP));
      server.listener.set(ptr::null_mut());
      server.listener_closed.set(true);
      server.check_drained();
      return Err(Error::from_reason(ffi::error(rc).to_string()));
    }
    Ok(server)
  }
}

/// Hands the bound, listening socket to libuv. On failure the socket is closed by `std_listener`.
///
/// # Safety
/// `l` is an initialised `uv_tcp_t`.
unsafe fn adopt(l: *mut Handle, std_listener: std::net::TcpListener) -> i32 {
  let fd = std_listener.into_raw_fd();
  let rc = ffi::uv_tcp_open(l, fd);
  if rc < 0 {
    drop(std::os::fd::OwnedFd::from_raw_fd(fd));
    return rc;
  }
  ffi::uv_listen(l, 511, on_connection)
}
