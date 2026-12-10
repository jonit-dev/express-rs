//! RX-21 libuv lane (spike): plain HTTP/1.1 on Node's own event loop. hyper's `http1` connection
//! is polled from libuv callbacks on the V8 thread (`conn.rs`), and the JS dispatch runs on the
//! same stack through `napi_make_callback`: no Tokio worker, no ThreadsafeFunction, no hop.
//! Every `unsafe` block of the lane lives under this module.
//!
//! Spike limits (RX-22 owns the rest): replies are buffered (`res.end`/`json`/`send`); a streamed
//! reply answers 501; request bodies are buffered up to `MAX_BODY`; no timeouts, no disconnect
//! events. Native stages: the CORS preflight answers on this thread (`tier0.rs`); static file reads and
//! compression run on the Tokio pool (RX-23, `offload_static` and `compress_reply`).
mod conn;
mod ffi;
mod stream;
mod tier0;

use std::{
  cell::{Cell, RefCell},
  future::Future,
  io,
  os::fd::{FromRawFd, IntoRawFd},
  pin::Pin,
  ptr,
  rc::Rc,
  sync::{
    atomic::{AtomicPtr, Ordering},
    Arc, Mutex,
  },
};

use http_body_util::{BodyExt, Full, Limited};
use hyper::{
  body::{Body, Bytes, Incoming},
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
  conn::{peer_addr, Conn, ConnWake},
  ffi::Handle,
  tier0::{AppRefs, NotFound, Routes, Tier0},
};
use crate::{
  native::{
    compress::{self, Choice, CompressSpec, Compressor, Plan},
    cors::CorsSpec,
    static_files::StaticSpec,
    Stage,
  },
  panic,
  request::{AbortSlot, Outcome, Reply, Request, RequestBody},
  server::{bind, build, build_parts, plain, run_stages, runtime, ListenInfo, Native, Notify, JS_DISPATCHES},
};

/// Buffered request body cap on this lane (the Tokio lane streams larger ones).
const MAX_BODY: usize = 1024 * 1024;

type ResFuture = Pin<Box<dyn Future<Output = io::Result<Response<Full<Bytes>>>>>>;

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
}

impl Server {
  pub fn queue(&self) -> &Arc<WakeQueue> {
    &self.queue
  }

  pub fn add(&self, c: *const Conn) {
    self.conns.borrow_mut().push(c);
  }

  pub fn remove(&self, c: *const Conn) {
    self.conns.borrow_mut().retain(|&p| !ptr::eq(p, c));
  }

  /// After `close()`: once the listener and every connection are gone, release the loop and tell JS.
  pub fn check_drained(&self) {
    if !self.listener_closed.get() || !self.conns.borrow().is_empty() || self.finished.replace(true) {
      return;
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
    unsafe {
      sys::napi_delete_reference(self.env, self.handler);
      sys::napi_async_destroy(self.env, self.ctx);
    }
    for cb in self.drained.borrow_mut().drain(..) {
      cb.call((), ThreadsafeFunctionCallMode::NonBlocking);
    }
  }

  /// Calls the JS dispatch with the request, on this stack. False: it could not run.
  fn call_js(&self, request: Request) -> bool {
    JS_DISPATCHES.fetch_add(1, Ordering::Relaxed);
    let env = self.env;
    // SAFETY: we are on the loop (V8) thread inside a libuv callback, as napi_make_callback requires.
    unsafe {
      let mut scope = ptr::null_mut();
      sys::napi_open_handle_scope(env, &mut scope);
      let (mut arg, mut func, mut recv) = (ptr::null_mut(), ptr::null_mut(), ptr::null_mut());
      let ok = <Request as ToNapiValue>::to_napi_value(env, request)
        .map(|v| arg = v)
        .is_ok()
        && sys::napi_get_reference_value(env, self.handler, &mut func) == sys::Status::napi_ok
        && sys::napi_get_global(env, &mut recv) == sys::Status::napi_ok;
      if ok {
        let mut out: napi_value = ptr::null_mut();
        let st = sys::napi_make_callback(env, self.ctx, recv, func, 1, &arg, &mut out);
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

  fn close(self: &Rc<Self>) {
    let l = self.listener.replace(ptr::null_mut());
    if !l.is_null() {
      // SAFETY: the listener is live; on_listener_closed frees it.
      unsafe { ffi::uv_close(l, on_listener_closed) };
    }
    let conns: Vec<_> = self.conns.borrow().clone();
    for c in conns {
      // SAFETY: connections are freed only in their close callback, on this thread.
      unsafe { (*c).shutdown() };
    }
  }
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
pub struct Svc {
  server: Rc<Server>,
  peer: std::net::SocketAddr,
}

impl Svc {
  pub fn new(server: Rc<Server>, peer: std::net::SocketAddr) -> Self {
    Self { server, peer }
  }
}

impl Service<hyper::Request<Incoming>> for Svc {
  type Response = Response<Full<Bytes>>;
  type Error = io::Error;
  type Future = ResFuture;

  fn call(&self, req: hyper::Request<Incoming>) -> ResFuture {
    Box::pin(handle(self.server.clone(), self.peer, req))
  }
}

/// Clears the abort watcher when the request ends, so a closure over `req` cannot keep it alive.
struct SlotGuard(Arc<Mutex<AbortSlot>>);

impl Drop for SlotGuard {
  fn drop(&mut self) {
    AbortSlot::finish(&self.0);
  }
}

async fn handle(
  server: Rc<Server>,
  peer: std::net::SocketAddr,
  req: hyper::Request<Incoming>,
) -> io::Result<Response<Full<Bytes>>> {
  let (parts, body) = req.into_parts();
  if let Some(res) = server.tier0.answer(&parts) {
    return Ok(res);
  }
  let choice = server.native.compressor().map(|_| Compressor::choose(&parts));
  let (parts, native_miss) = match offload_static(&server.native, parts).await {
    Ok(res) => return Ok(res),
    Err(unanswered) => unanswered,
  };
  let buffered = if body.is_end_stream() {
    None
  } else {
    match Limited::new(body, MAX_BODY).collect().await {
      Ok(c) => Some(c.to_bytes()).filter(|b| !b.is_empty()),
      Err(e) if e.is::<http_body_util::LengthLimitError>() => {
        return Ok(plain(StatusCode::PAYLOAD_TOO_LARGE, "Payload Too Large"))
      }
      Err(e) => return Err(io::Error::new(io::ErrorKind::ConnectionAborted, e)),
    }
  };
  let (tx, rx) = oneshot::channel();
  let slot = Arc::new(Mutex::new(AbortSlot::default()));
  let _guard = SlotGuard(slot.clone());
  let body = RequestBody {
    stream: None,
    buffered,
    deadline: None,
  };
  if !server.call_js(Request::new(parts, body, peer, Vec::new(), tx, slot, native_miss)) {
    return Ok(plain(StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error"));
  }
  Ok(match rx.await {
    Ok(Outcome::Reply(reply)) => compress_reply(&server.native, choice, reply).await,
    // ponytail: streamed replies are RX-22; the body channel is dropped, so write_chunk reports a lost client.
    Ok(Outcome::Stream(..)) => plain(
      StatusCode::NOT_IMPLEMENTED,
      "Streaming is not supported on the uv lane yet",
    ),
    // An Err makes hyper drop the connection, as socket.destroy() does in Node.
    Ok(Outcome::Destroy) => return Err(io::Error::new(io::ErrorKind::ConnectionAborted, "socket destroyed")),
    Err(_) => plain(StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error"),
  })
}

/// RX-23: the static stages (file reads, and compression of what they serve) run on the Tokio pool; the V8
/// thread only polls the join handle, and the waker comes back through the connection's wake queue.
/// Err: no stage answered. The request comes back with the bitmask of static misses.
async fn offload_static(
  native: &Arc<Native>,
  parts: hyper::http::request::Parts,
) -> std::result::Result<Response<Full<Bytes>>, (hyper::http::request::Parts, u32)> {
  if !native.may_serve_static(&parts) {
    return Err((parts, 0));
  }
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
  server: Option<Rc<Server>>,
  /// Filled by `addCors` / `setTier0` before `listen()`, which hands it to the `Server`.
  tier0: Tier0,
  native: Native,
}

#[napi]
impl UvServer {
  #[napi(constructor, catch_unwind)]
  pub fn new() -> Self {
    Self {
      handler: ptr::null_mut(),
      server: None,
      tier0: Tier0::default(),
      native: Native::default(),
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

  /// A leading `cors()` layer: its preflight is answered without JS.
  #[napi(catch_unwind)]
  pub fn add_cors(&mut self, spec: CorsSpec) {
    self.native.stages.push(Stage::Cors(spec.clone())); // a static hit behind it carries the CORS headers
    self.tier0.cors.get_or_insert(spec); // the first leading cors() layer answers, as in Express
  }

  /// Appends a native `express.static` stage (RX-23: its file reads run on the Tokio pool).
  #[napi(catch_unwind)]
  pub fn add_static(&mut self, spec: StaticSpec) {
    self.native.stages.push(Stage::Static(spec));
  }

  /// Appends a native `compression()` stage (RX-23: the encoding runs on the Tokio pool).
  #[napi(catch_unwind)]
  pub fn add_compress(&mut self, spec: CompressSpec) {
    self.native.stages.push(Stage::Compress(Compressor::new(spec)));
  }

  /// `ext\ttype` lines; native static responses use them for Content-Type.
  #[napi(catch_unwind)]
  pub fn set_mime_types(&mut self, table: String) {
    self.native.mime = table
      .lines()
      .filter_map(|l| l.split_once('\t'))
      .map(|(e, t)| (e.to_owned(), t.to_owned()))
      .collect();
  }

  /// Mirrors `app.enabled('x-powered-by')` on native static responses.
  #[napi(catch_unwind)]
  pub fn set_powered_by(&mut self, on: bool) {
    self.native.powered_by = on;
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
  pub fn listen(&mut self, env: Env, port: u32, host: Option<String>) -> Result<ListenInfo> {
    if self.server.is_some() || self.handler.is_null() {
      return Err(Error::from_reason("already listening or no handler"));
    }
    let port = u16::try_from(port).map_err(|_| Error::from_reason(format!("port out of range: {port}")))?;
    let std_listener = bind(host.as_deref(), port)?;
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
    let server = start(env.raw(), own, std_listener, std::mem::take(&mut self.tier0), native)?;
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

  // ponytail: idle-only close and timeouts are RX-22; these keep the JS surface of the Tokio lane.
  #[napi(catch_unwind)]
  pub fn close_idle_connections(&self) {}

  #[napi(catch_unwind)]
  pub fn set_timeout_ms(&self, _name: String, _ms: u32) {}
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
  std_listener: std::net::TcpListener,
  tier0: Tier0,
  native: Arc<Native>,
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
      lp: lp.cast(),
      listener: Cell::new(ptr::null_mut()),
      conns: RefCell::new(Vec::new()),
      listener_closed: Cell::new(false),
      finished: Cell::new(false),
      drained: RefCell::new(Vec::new()),
      queue,
      tier0,
      native,
    });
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
