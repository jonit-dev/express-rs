use std::{
  collections::HashMap,
  future::Future,
  io,
  net::{Ipv4Addr, Ipv6Addr, SocketAddr},
  panic::AssertUnwindSafe,
  pin::Pin,
  sync::{mpsc, Arc, Mutex, OnceLock, RwLock},
  time::Duration,
};

use futures_util::FutureExt;
use http_body_util::{BodyExt, Full};
use hyper::{
  body::{Body, Bytes, Incoming},
  header::{HeaderName, HeaderValue},
  service::service_fn,
  Method, Response, StatusCode,
};
use hyper_util::rt::{TokioExecutor, TokioIo};
use napi::{
  bindgen_prelude::*,
  sys,
  threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode},
};
use napi_derive::napi;
use tokio::sync::oneshot;
use tokio_rustls::TlsAcceptor;

use crate::{
  async_queue::AsyncQueue,
  conn::{self, Active, ConnState, Deadline, Lifecycle, Timeouts},
  native::{
    body::{self as body_stage, BodySpec},
    cache::{CacheStage, ResponseCache},
    compress::{Choice, CompressSpec, Compressor},
    cors::{self, CorsSpec},
    rate_limit::RateLimiter,
    static_files::{self, StaticSpec, StaticStage},
    Inline, Stage,
  },
  panic,
  raw_stream::{self, Prefixed, StreamHandoff},
  request::{AbortGuard, AbortNotify, AbortSlot, Outcome, Reply, Request, RequestBody, DISPATCH_STRIDE},
  stream::{self, ChanBody},
  tls::{self, TlsSpec},
  upgrade::{self, UpgradeFn},
};

/// A one-shot body (`res.end(body)`, native stages) or a streamed one (RX-08).
// Boxed: a streamed body is 200 bytes, and every reply (and each copy hyper makes of it) would carry them.
pub(crate) type ResBody = http_body_util::Either<Full<Bytes>, Box<ChanBody>>;

pub(crate) fn left(res: Response<Full<Bytes>>) -> Response<ResBody> {
  res.map(ResBody::Left)
}

/// The JS dispatch function. It receives an array of requests: everything queued since its last entry.
type BatchFn = ThreadsafeFunction<Batch, (), Batch, Status, false>;
pub(crate) type Notify = ThreadsafeFunction<(), (), (), Status, false>;

/// RX-23: finished hyper requests wait here; the first one into an empty queue wakes the V8 thread
/// (one TSFN call), and that one JS entry takes the whole queue. Under light load a batch holds one request.
struct Handler {
  js: BatchFn,
  queue: Arc<AsyncQueue<Request>>,
  /// RX-27: the batch is a flat array (`DISPATCH_STRIDE` values per request) instead of an array of handles.
  flat: bool,
}

impl Handler {
  fn new(js: BatchFn, flat: bool) -> Self {
    Self {
      js,
      queue: Default::default(),
      flat,
    }
  }

  /// Queues the request for JS. A failed wake (closing) drops what is queued: those requests answer 500.
  fn dispatch(&self, request: Request) -> Status {
    if !self.queue.push(request) {
      return Status::Ok;
    }
    let status = self.js.call(
      Batch(self.queue.clone(), self.flat),
      ThreadsafeFunctionCallMode::NonBlocking,
    );
    if status != Status::Ok {
      drop(self.queue.reset());
    }
    status
  }
}

/// The queue as the JS entry sees it: taken when the TSFN callback converts the argument, on the V8 thread.
pub struct Batch(Arc<AsyncQueue<Request>>, bool);

impl ToNapiValue for Batch {
  unsafe fn to_napi_value(env: sys::napi_env, batch: Self) -> Result<sys::napi_value> {
    batch_value(env, take_batch(&batch.0), batch.1)
  }
}

/// The JS value of a batch: an array of handles, or (`flat`) an array holding `DISPATCH_STRIDE` values per request.
///
/// # Safety
/// `env` must be the live env of the V8 thread, inside a handle scope (a `ToNapiValue` call or a napi method).
unsafe fn batch_value(env: sys::napi_env, mut requests: Vec<Request>, flat: bool) -> Result<sys::napi_value> {
  if !flat {
    return Vec::<Request>::to_napi_value(env, requests);
  }
  // A single opaque owner for the batch avoids one JS wrapper and finalizer per request.
  // Mixed batches keep the original order and ordinary dispatch representation.
  if !requests.is_empty() && requests.iter().all(|r| r.json_route) {
    let texts = requests
      .iter_mut()
      .map(Request::json_text)
      .collect::<Result<Vec<_>>>()?;
    let handles = External::new(requests.into_iter().map(Some).collect::<Vec<_>>());
    return ToNapiValue::to_napi_value(env, (texts, handles));
  }
  let mut array = std::ptr::null_mut();
  if sys::napi_create_array_with_length(env, requests.len() * DISPATCH_STRIDE, &mut array) != sys::Status::napi_ok {
    return Err(Error::from_reason("napi could not create the batch"));
  }
  for (i, request) in requests.into_iter().enumerate() {
    for (j, value) in request.into_dispatch_values(env)?.into_iter().enumerate() {
      if sys::napi_set_element(env, array, (i * DISPATCH_STRIDE + j) as u32, value) != sys::Status::napi_ok {
        return Err(Error::from_reason("napi could not fill the batch"));
      }
    }
  }
  Ok(array)
}

/// What `BatchQueue.take` returns: the batch, converted to JS by `batch_value`.
pub struct Taken(Vec<Request>, bool);

impl ToNapiValue for Taken {
  unsafe fn to_napi_value(env: sys::napi_env, taken: Self) -> Result<sys::napi_value> {
    batch_value(env, taken.0, taken.1)
  }
}

fn take_batch(queue: &AsyncQueue<Request>) -> Vec<Request> {
  let requests = queue.take();
  if !requests.is_empty() {
    JS_ENTRIES.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
  }
  requests
}

/// A route's queue, for JS to pull the next batch on the next event-loop turn (`lib/batch.js`).
/// Rust wakes JS only while JS is idle: an empty `take()` makes it idle again.
/// It is not a `RustServer` method: requests still in flight after `close()` must drain.
#[napi]
pub struct BatchQueue {
  queue: Arc<AsyncQueue<Request>>,
  flat: bool,
}

#[napi]
impl BatchQueue {
  // A parser miss or a handler error needs the ordinary request exactly once.
  #[napi(catch_unwind, skip_typescript)]
  pub fn resume_json(&self, batch: &mut External<Vec<Option<Request>>>, index: u32) -> Result<Taken> {
    let mut req = batch
      .get_mut(index as usize)
      .and_then(Option::take)
      .ok_or_else(|| Error::from_reason("missing JSON request"))?;
    req.json_route = false;
    Ok(Taken(vec![req], true))
  }

  #[napi(catch_unwind, skip_typescript)]
  pub fn flush_json(&self, batch: &mut External<Vec<Option<Request>>>, frames: Vec<Option<String>>) -> Result<()> {
    if batch.len() != frames.len() {
      return Err(Error::from_reason("incomplete JSON batch"));
    }
    for (slot, frame) in batch.iter_mut().zip(frames) {
      if let Some(request) = slot.take() {
        let frame = frame.ok_or_else(|| Error::from_reason("missing JSON reply"))?;
        // An unknown snapshot drops this request (500) and keeps the rest of the batch.
        if let Ok(frame) = crate::snapshot::Frame::resolve(frame) {
          request.send_json(frame);
        }
      }
    }
    Ok(())
  }

  #[napi(catch_unwind, ts_return_type = "any[]")]
  pub fn take(&self) -> Taken {
    Taken(take_batch(&self.queue), self.flat)
  }
}

#[napi(object)]
pub struct ListenInfo {
  pub address: String,
  pub family: String,
  pub port: u32,
}

/// Node's default (no host): dual-stack `::`, or `0.0.0.0` where IPv6 is unavailable.
/// Windows sockets default to IPv6-only, so the flag is set explicitly.
/// `reuse_port` (RX-28 workers) sets `SO_REUSEPORT`, so every isolate binds the same port and the kernel spreads
/// the accepts. Windows has no such option; the JS side never asks for it there.
pub(crate) fn bind(host: Option<&str>, port: u16, reuse_port: bool) -> io::Result<std::net::TcpListener> {
  use socket2::{Domain, Protocol, Socket, Type};
  let open = |addr: SocketAddr, dual: bool| -> io::Result<std::net::TcpListener> {
    let sock = Socket::new(Domain::for_address(addr), Type::STREAM, Some(Protocol::TCP))?;
    if dual {
      sock.set_only_v6(false)?;
    }
    #[cfg(unix)]
    {
      sock.set_reuse_address(true)?;
      if reuse_port {
        sock.set_reuse_port(true)?;
      }
    }
    sock.bind(&addr.into())?;
    sock.listen(511)?;
    Ok(sock.into())
  };
  if let Some(host) = host.filter(|h| *h != "::") {
    if !reuse_port {
      return std::net::TcpListener::bind((host, port));
    }
    let addr = std::net::ToSocketAddrs::to_socket_addrs(&(host, port))?
      .next()
      .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "host resolves to no address"))?;
    return open(addr, false);
  }
  open(SocketAddr::from((Ipv6Addr::UNSPECIFIED, port)), true)
    .or_else(|_| open(SocketAddr::from((Ipv4Addr::UNSPECIFIED, port)), false))
}

/// Requests handed to JS (test probe for "0 JS calls" acceptance criteria).
pub(crate) static JS_DISPATCHES: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

#[napi(catch_unwind)]
pub fn js_dispatch_count() -> i64 {
  JS_DISPATCHES.load(std::sync::atomic::Ordering::Relaxed) as i64
}

/// JS entries of the Tokio lane's dispatch (one per batch). Fewer than `js_dispatch_count` under load.
static JS_ENTRIES: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

#[napi(catch_unwind)]
pub fn js_entry_count() -> i64 {
  JS_ENTRIES.load(std::sync::atomic::Ordering::Relaxed) as i64
}

static RUNTIME_INITS: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

/// How many Tokio runtimes this process built: 0 before a lane needs one, then 1 however many isolates run (RX-28).
#[napi(catch_unwind)]
pub fn runtime_init_count() -> u32 {
  RUNTIME_INITS.load(std::sync::atomic::Ordering::Relaxed)
}

/// One Tokio runtime per process, shared by every server (test suites open thousands).
pub(crate) fn runtime() -> &'static tokio::runtime::Runtime {
  static RT: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
  RT.get_or_init(|| {
    RUNTIME_INITS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    tokio::runtime::Builder::new_multi_thread()
      .worker_threads(std::thread::available_parallelism().map_or(8, |p| p.get().min(8)))
      .enable_all()
      .build()
      .expect("tokio runtime")
  })
}

/// RX-03 native stages: the leading run of native middleware, in Express order.
#[derive(Default)]
pub(crate) struct Native {
  pub(crate) json: Option<JsonRoute>,
  pub(crate) stages: Vec<Stage>,
  /// RX-19 stages that answer before `stages`.
  pub(crate) inline: Vec<Inline>,
  bodies: Vec<BodySpec>,
  /// Extension (no dot, lower case) to Content-Type, built from send's mime-types in JS.
  pub(crate) mime: HashMap<String, HeaderValue>,
  pub(crate) powered_by: bool,
  /// RX-25: handlers that run in Rust with no V8 call.
  pub(crate) lowered: crate::lower::Lowered,
}

pub(crate) struct JsonRoute {
  pub(crate) stack: Option<crate::replies::Fields>,
  /// The stack fields as `name: value` lines, when a HeaderMap would keep them as they are:
  /// unique names and none of the reply's own content-type, content-length or etag.
  pub(crate) head: Option<String>,
  prefix_len: usize,
  pub(crate) method: String,
  pub(crate) path: String,
  pub(crate) limit: u32,
}

fn plain_head(fields: &crate::replies::Fields) -> Option<String> {
  let mut names = std::collections::HashSet::new();
  let mut head = String::new();
  for (name, value) in fields.iter() {
    if !names.insert(name)
      || [
        hyper::header::CONTENT_TYPE,
        hyper::header::CONTENT_LENGTH,
        hyper::header::ETAG,
      ]
      .contains(name)
    {
      return None;
    }
    head.push_str(name.as_str());
    head.push_str(": ");
    head.push_str(value.to_str().ok()?);
    head.push_str("\r\n");
  }
  Some(head)
}

/// Send URL, log prefix and suffix, then cookie pairs. Only the URL is also needed by the router.
/// Header values were checked for quotes, backslashes and tabs. Both transports build the frame here.
pub(crate) fn stack_text(uri: &str, peer: SocketAddr, cookie: &str, referer: &str, agent: &str) -> Option<String> {
  if uri.contains(['"', '\\']) {
    return None;
  }
  let referer = if referer.is_empty() { "-" } else { referer };
  let agent = if agent.is_empty() { "-" } else { agent };
  let mut input = format!("{uri}\n{} - - [\n \"{referer}\" \"{agent}\"", peer.ip());
  crate::native::middleware::append_cookies(&mut input, cookie)?;
  Some(input)
}

impl JsonRoute {
  // A miss must precede all handler effects so the original middleware can run once.
  pub(crate) fn stack_input(&self, parts: &hyper::http::request::Parts, peer: SocketAddr) -> Option<String> {
    let h = &parts.headers;
    if parts.version != hyper::Version::HTTP_11
      || ["authorization", "content-length", "transfer-encoding", "upgrade"]
        .iter()
        .any(|k| h.contains_key(*k))
    {
      return None;
    }
    let single = |name: &'static str| {
      let mut all = h.get_all(name).iter();
      let value = match all.next() {
        Some(v) => v.to_str().ok()?,
        None => "",
      };
      if all.next().is_some() || value.contains(['"', '\\', '\t']) {
        return None;
      }
      Some(value)
    };
    let cookie = single("cookie")?;
    let mut referer = single("referer")?;
    if referer.is_empty() {
      referer = single("referrer")?;
    }
    let agent = single("user-agent")?;
    stack_text(parts.uri.path_and_query()?.as_str(), peer, cookie, referer, agent)
  }

  /// The route path up to its first parameter: a request outside it cannot match.
  pub(crate) fn prefix(&self) -> &str {
    &self.path[..self.prefix_len]
  }

  pub(crate) fn text<'a>(&self, parts: &'a hyper::http::request::Parts, body: &'a RequestBody) -> Option<&'a str> {
    if parts.method.as_str() != self.method || parts.uri.authority().is_some() {
      return None;
    }
    if parts.method == Method::GET {
      // Express evaluates freshness after the handler. Validators need the full reply path.
      // Only rule out misses. Express still matches every candidate and handles case folding.
      if !parts.uri.path().starts_with(self.prefix())
        || parts.headers.contains_key(hyper::header::IF_NONE_MATCH)
        || parts.headers.contains_key(hyper::header::IF_MODIFIED_SINCE)
      {
        return None;
      }
      return Some(parts.uri.path_and_query()?.as_str());
    }
    let bytes = body.buffered.as_ref()?;
    if parts.uri.path() != self.path
      || bytes.len() > self.limit as usize
      || !crate::request::is_utf8_json(parts.headers.iter())
    {
      return None;
    }
    std::str::from_utf8(bytes).ok()
  }
}

impl Native {
  // JSON dispatch covers only the leading native middleware. All other layers use ordinary replies.
  pub(crate) fn json_parts(&self, frame: String) -> Option<(hyper::http::response::Parts, Bytes)> {
    let bytes = Bytes::from(frame);
    let status = StatusCode::from_bytes(bytes.get(..3)?).ok()?;
    let body = bytes.slice(3..);
    let mut res = Response::new(());
    *res.status_mut() = status;
    let h = res.headers_mut();
    if let Some(fields) = self.json.as_ref().and_then(|j| j.stack.as_ref()) {
      h.reserve(fields.len() + 3);
      for (k, v) in fields.iter() {
        h.append(k.clone(), v.clone());
      }
    } else {
      h.insert("x-powered-by", HeaderValue::from_static("Express"));
    }
    if let Some(Stage::Cors(spec)) = self.stages.first() {
      cors::add_simple(spec, h);
    }
    h.insert(
      hyper::header::CONTENT_TYPE,
      HeaderValue::from_static("application/json; charset=utf-8"),
    );
    h.insert(hyper::header::CONTENT_LENGTH, HeaderValue::from(body.len()));
    h.insert(
      hyper::header::ETAG,
      HeaderValue::from_str(&crate::etag::etag(&body, true)).ok()?,
    );
    Some((res.into_parts().0, body))
  }

  async fn json_response(&self, frame: crate::snapshot::Frame, choice: Option<&Choice>) -> Response<Full<Bytes>> {
    let Some((head, body)) = self.json_parts(frame.expand()) else {
      return plain(StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error");
    };
    match self.compressor().zip(choice) {
      Some((c, choice)) => c.apply_parts(choice, head, body).await,
      None => Response::from_parts(head, Full::new(body)),
    }
  }

  pub(crate) fn set_json_route(&mut self, method: String, path: String, limit: u32, source: String) -> bool {
    if !crate::lower::analyzer::json::accepts(&source, method == "GET") {
      return false;
    }
    let prefix_len = path.find([':', '*', '{', '\\']).unwrap_or(path.len());
    self.json = Some(JsonRoute {
      head: None,
      stack: None,
      method,
      path,
      limit,
      prefix_len,
    });
    true
  }

  pub(crate) fn set_stack_route(&mut self, path: String, source: String, lines: String) -> bool {
    if !crate::lower::analyzer::json::accepts_with_cookies(&source, true, true) {
      return false;
    }
    let Ok(block) = crate::replies::PreparedHeaders::new(lines) else {
      return false;
    };
    let prefix_len = path.find([':', '*', '{', '\\']).unwrap_or(path.len());
    let head = plain_head(&block.fields);
    self.json = Some(JsonRoute {
      head,
      stack: Some(block.fields),
      method: "GET".into(),
      path,
      limit: 0,
      prefix_len,
    });
    true
  }

  pub(crate) fn set_mime_types(&mut self, table: &str) {
    self.mime = table
      .lines()
      .filter_map(|l| l.split_once('\t'))
      .filter_map(|(e, t)| HeaderValue::from_str(t).ok().map(|v| (e.to_owned(), v)))
      .collect();
  }

  /// True when a static stage could serve this request (GET/HEAD under its mount), checked without I/O.
  /// Only then do the stages need the pool for their file reads (the libuv lane, RX-23).
  #[cfg(unix)]
  pub(crate) fn may_serve_static(&self, parts: &hyper::http::request::Parts) -> bool {
    (parts.method == Method::GET || parts.method == Method::HEAD)
      && self.stages.iter().any(|s| {
        matches!(s, Stage::Static(stage)
          if static_files::strip_mount(parts.uri.path(), &stage.spec.mount, stage.spec.case_sensitive).is_some())
      })
  }

  /// The compression stage, if any. Every JS reply comes after the whole native run.
  pub(crate) fn compressor(&self) -> Option<&Compressor> {
    self.stages.iter().find_map(|s| match s {
      Stage::Compress(c) => Some(c),
      _ => None,
    })
  }
}

struct Shared {
  routers: HashMap<Method, matchit::Router<usize>>,
  fallback: Option<usize>,
  native: Native,
  // Cleared on close so the TSFNs release the Node event loop.
  handlers: RwLock<Vec<Handler>>,
  abort_notify: RwLock<Option<Arc<AbortNotify>>>,
  /// A handler that has not replied by then gets a 500 (bridge benchmarks only; Node has none).
  timeout: Option<Duration>,
  timeouts: Arc<Timeouts>,
  encrypted: bool,
  /// RX-18: set when the first `upgrade` listener appears; upgrade requests skip routing and go here.
  upgrade: OnceLock<UpgradeFn>,
}

#[napi]
pub struct RustServer {
  routers: HashMap<Method, matchit::Router<usize>>,
  handlers: Vec<Handler>,
  fallback: Option<usize>,
  native: Native,
  /// RX-25: cleared by JS to stop lowered routes from answering (see `lib/lower.js`).
  lowering: Arc<std::sync::atomic::AtomicBool>,
  abort_notify: Option<Arc<AbortNotify>>,
  timeout: Option<Duration>,
  timeouts: Arc<Timeouts>,
  shared: Option<Arc<Shared>>,
  life: Option<Arc<Lifecycle>>,
  /// Fires once the accept loop has dropped the listener (port free).
  closed: Option<mpsc::Receiver<()>>,
}

#[napi]
impl RustServer {
  /// `timeout_ms`: a handler that has not replied by then gets a 500 (none by default, as Node).
  #[napi(constructor, catch_unwind)]
  pub fn new(timeout_ms: Option<u32>) -> Self {
    Self {
      routers: HashMap::new(),
      handlers: Vec::new(),
      fallback: None,
      native: Native::default(),
      lowering: Arc::new(std::sync::atomic::AtomicBool::new(true)),
      abort_notify: None,
      timeout: timeout_ms.map(|ms| Duration::from_millis(ms as u64)),
      timeouts: Default::default(),
      shared: None,
      life: None,
      closed: None,
    }
  }

  /// Node's `keepAliveTimeout`, `keepAliveTimeoutBuffer`, `headersTimeout`, `requestTimeout`
  /// (ms, 0 = off). Applies to open connections too.
  #[napi(catch_unwind)]
  pub fn set_timeout_ms(&self, name: String, ms: u32) -> Result<()> {
    if self.timeouts.set(&name, ms) {
      Ok(())
    } else {
      Err(Error::from_reason(format!("unknown timeout {name}")))
    }
  }

  /// `server.closeIdleConnections()`: closes keep-alive connections with no request in flight.
  #[napi(catch_unwind)]
  pub fn close_idle_connections(&self) {
    if let Some(life) = &self.life {
      life.close_idle.send_modify(|n| *n += 1);
    }
  }

  /// `server.closeAllConnections()`: drops every connection, in-flight requests included.
  #[napi(catch_unwind)]
  pub fn close_all_connections(&self) {
    if let Some(life) = &self.life {
      life.close_all.send_modify(|n| *n += 1);
    }
  }

  #[napi(
    catch_unwind,
    ts_args_type = "method: string, path: string, handler: (batch: Request[]) => void"
  )]
  pub fn add_route(&mut self, method: String, path: String, handler: BatchFn) -> Result<BatchQueue> {
    if self.shared.is_some() {
      return Err(Error::from_reason("addRoute after listen"));
    }
    let method =
      Method::from_bytes(method.to_ascii_uppercase().as_bytes()).map_err(|e| Error::from_reason(e.to_string()))?;
    let idx = self.handlers.len();
    self
      .routers
      .entry(method)
      .or_default()
      .insert(to_matchit(&path), idx)
      .map_err(|e| Error::from_reason(e.to_string()))?;
    Ok(self.push_handler(handler, false))
  }

  /// Handler for every request no route matched (the Express shim's single entry point).
  #[napi(catch_unwind, ts_args_type = "handler: (batch: any[]) => void")]
  pub fn set_fallback(&mut self, handler: BatchFn) -> Result<BatchQueue> {
    if self.shared.is_some() {
      return Err(Error::from_reason("setFallback after listen"));
    }
    self.fallback = Some(self.handlers.len());
    Ok(self.push_handler(handler, true))
  }

  fn push_handler(&mut self, js: BatchFn, flat: bool) -> BatchQueue {
    let handler = Handler::new(js, flat);
    let queue = handler.queue.clone();
    self.handlers.push(handler);
    BatchQueue { queue, flat }
  }

  /// Registers the shared weak abort handler notified with the watched request id on disconnect.
  #[napi(catch_unwind, ts_args_type = "handler: (id: number) => void")]
  pub fn set_abort_handler(&mut self, handler: AbortNotify) {
    let notify = Some(Arc::new(handler));
    if let Some(shared) = &self.shared {
      *panic::write(&shared.abort_notify) = notify.clone();
    }
    self.abort_notify = notify;
  }

  /// RX-18: the JS entry for `Connection: upgrade` requests. Call it once the server listens.
  #[napi(catch_unwind, ts_args_type = "handler: (request: Request) => void")]
  pub fn set_upgrade(&self, handler: UpgradeFn) {
    if let Some(shared) = &self.shared {
      let _ = shared.upgrade.set(handler);
    }
  }

  /// Appends a native `express.static` stage (call in Express order, before listen).
  #[napi(catch_unwind)]
  pub fn add_static(&mut self, spec: StaticSpec) {
    self.native.stages.push(Stage::Static(StaticStage::new(spec)));
  }

  /// Appends a native `cors()` preflight stage.
  #[napi(catch_unwind)]
  pub fn add_cors(&mut self, spec: CorsSpec) {
    self.native.stages.push(Stage::Cors(spec));
  }

  /// Appends a native `compression()` stage.
  #[napi(catch_unwind)]
  pub fn add_compress(&mut self, spec: CompressSpec) {
    self.native.stages.push(Stage::Compress(Compressor::new(spec)));
  }

  /// Registers a native body stage (`express.json()` / `express.urlencoded()`).
  #[napi(catch_unwind)]
  pub fn add_body(&mut self, spec: BodySpec) {
    self.native.bodies.push(spec);
  }

  /// Appends a native `express.rateLimit()` stage (RX-19).
  #[napi(catch_unwind)]
  pub fn add_rate_limit(&mut self, limiter: &RateLimiter, message: String, etag: String) -> Result<()> {
    self.native.add_rate_limit(limiter, &message, &etag)
  }

  /// Appends a native `express.cache()` stage (RX-19).
  #[napi(catch_unwind)]
  pub fn add_cache(&mut self, cache: &ResponseCache) {
    self.native.inline.push(Inline::Cache(CacheStage::new(cache)));
  }

  /// `ext\ttype` lines; native stages use them for Content-Type.
  #[napi(catch_unwind)]
  pub fn set_mime_types(&mut self, table: String) {
    self.native.set_mime_types(&table);
  }

  /// RX-25: the router's layers; routes the analyzer proves answer in Rust. Returns how many lowered.
  #[napi(catch_unwind)]
  pub fn set_lowered(&mut self, spec: crate::lower::LowerSpec) -> u32 {
    self.native.set_lowered(&spec, self.lowering.clone())
  }

  #[napi(catch_unwind, skip_typescript)]
  pub fn set_json_route(&mut self, method: String, path: String, limit: u32, source: String) -> bool {
    self.native.set_json_route(method, path, limit, source)
  }

  #[napi(catch_unwind, skip_typescript)]
  pub fn set_stack_route(&mut self, path: String, source: String, lines: String) -> bool {
    self.native.set_stack_route(path, source, lines)
  }

  /// RX-25: stops (false) or resumes lowered routes; JS calls it when an app setting they copied changes.
  #[napi(catch_unwind)]
  pub fn set_lowering(&self, on: bool) {
    self.lowering.store(on, std::sync::atomic::Ordering::Relaxed);
  }

  /// Mirrors `app.enabled('x-powered-by')` on native responses.
  #[napi(catch_unwind)]
  pub fn set_powered_by(&mut self, on: bool) {
    self.native.powered_by = on;
  }

  /// Binds synchronously and returns the bound address.
  #[napi(catch_unwind)]
  pub fn listen(&mut self, env: Env, port: u32, host: Option<String>, reuse_port: Option<bool>) -> Result<ListenInfo> {
    self.bind_and_serve(env, port, host, reuse_port.unwrap_or(false), None)
  }

  /// Validates TLS credentials, binds synchronously, and serves HTTPS / HTTP/2 via ALPN.
  #[napi(catch_unwind)]
  pub fn listen_tls(&mut self, env: Env, port: u32, host: Option<String>, tls: TlsSpec) -> Result<ListenInfo> {
    if self.shared.is_some() {
      return Err(Error::from_reason("already listening"));
    }
    let acceptor = tls::build_acceptor(&tls).map_err(Error::from_reason)?;
    self.bind_and_serve(env, port, host, false, Some(acceptor))
  }

  fn bind_and_serve(
    &mut self,
    env: Env,
    port: u32,
    host: Option<String>,
    reuse_port: bool,
    acceptor: Option<TlsAcceptor>,
  ) -> Result<ListenInfo> {
    if self.shared.is_some() {
      return Err(Error::from_reason("already listening"));
    }
    let port = u16::try_from(port).map_err(|_| Error::from_reason(format!("port out of range: {port}")))?;
    let std_listener = bind(host.as_deref(), port, reuse_port)?;
    std_listener.set_nonblocking(true)?;
    let local = std_listener.local_addr()?;
    let info = ListenInfo {
      address: local.ip().to_string(),
      family: if local.is_ipv6() { "IPv6" } else { "IPv4" }.to_owned(),
      port: local.port() as u32,
    };

    let shared = Arc::new(Shared {
      routers: std::mem::take(&mut self.routers),
      fallback: self.fallback,
      native: std::mem::take(&mut self.native),
      handlers: RwLock::new(std::mem::take(&mut self.handlers)),
      abort_notify: RwLock::new(self.abort_notify.take()),
      timeout: self.timeout,
      timeouts: self.timeouts.clone(),
      encrypted: acceptor.is_some(),
      upgrade: OnceLock::new(),
    });
    let life = Arc::new(Lifecycle::default());
    // The accept loop lives on the shared Tokio pool, not on this isolate: when a worker thread dies (RX-28) it must stop
    // accepting, or its SO_REUSEPORT socket keeps taking connections it can only answer with 503 (audit napi-unsafe-1).
    let weak = Arc::downgrade(&life);
    env.add_env_cleanup_hook(weak, |weak| {
      if let Some(life) = weak.upgrade() {
        life.stop.send_replace(true);
      }
    })?;
    let (closed_tx, closed_rx) = mpsc::channel();
    let listener = {
      let _guard = runtime().enter();
      tokio::net::TcpListener::from_std(std_listener)?
    };
    runtime().spawn(accept_loop(listener, shared.clone(), life.clone(), closed_tx, acceptor));
    self.shared = Some(shared);
    self.life = Some(life);
    self.closed = Some(closed_rx);
    Ok(info)
  }

  /// `server.ref()` / `server.unref()`: whether the handlers keep the Node event loop alive.
  // napi 3.17 marks refer/unref deprecated (refcount note), but they are the only way to
  // call napi_ref/unref_threadsafe_function, which is exactly event-loop keep-alive.
  #[allow(deprecated)]
  #[napi(catch_unwind)]
  pub fn set_ref(&mut self, env: Env, on: bool) -> Result<()> {
    let apply = |h: &mut Handler| if on { h.js.refer(&env) } else { h.js.unref(&env) };
    match &self.shared {
      Some(shared) => panic::write(&shared.handlers).iter_mut().try_for_each(apply),
      None => self.handlers.iter_mut().try_for_each(apply),
    }
  }

  /// Calls `cb` once every connection has finished after `close()` (at once if never listening).
  #[napi(catch_unwind)]
  pub fn on_drained(&self, cb: Notify) {
    let Some(life) = &self.life else {
      cb.call((), ThreadsafeFunctionCallMode::NonBlocking);
      return;
    };
    let mut live = life.live.subscribe();
    runtime().spawn(async move {
      let _ = live.wait_for(|n| *n == 0).await;
      cb.call((), ThreadsafeFunctionCallMode::NonBlocking);
    });
  }

  #[napi(catch_unwind)]
  pub fn close(&mut self) {
    self.handlers.clear();
    self.abort_notify = None;
    if let Some(life) = &self.life {
      life.stop.send_replace(true);
    }
    // Wait until the listener is dropped so the port can be reused at once. After this, the
    // accept loop has counted its last connection, so `live` only goes down.
    if let Some(closed) = self.closed.take() {
      let _ = closed.recv_timeout(Duration::from_secs(5));
    }
    // Requests already accepted still reach their handlers; the TSFNs (which hold the Node
    // event loop open) are released once the last connection has ended.
    if let (Some(shared), Some(life)) = (self.shared.take(), &self.life) {
      let mut live = life.live.subscribe();
      runtime().spawn(async move {
        let _ = live.wait_for(|n| *n == 0).await;
        panic::write(&shared.handlers).clear();
        *panic::write(&shared.abort_notify) = None;
      });
    }
  }
}

/// Express style `/users/:id` and `*rest` to matchit `/users/{id}` and `{*rest}`.
fn to_matchit(path: &str) -> String {
  path
    .split('/')
    .map(|seg| {
      if let Some(name) = seg.strip_prefix(':') {
        format!("{{{name}}}")
      } else if let Some(name) = seg.strip_prefix('*') {
        format!("{{*{}}}", if name.is_empty() { "wildcard" } else { name })
      } else {
        seg.to_owned()
      }
    })
    .collect::<Vec<_>>()
    .join("/")
}

const MAX_HEAD: usize = 16 * 1024;
/// Pause after a failed `accept()` (out of descriptors): no spin, and new connections flow again once some free up.
const ACCEPT_BACKOFF: Duration = Duration::from_millis(10);

async fn accept_loop(
  listener: tokio::net::TcpListener,
  shared: Arc<Shared>,
  life: Arc<Lifecycle>,
  closed: mpsc::Sender<()>,
  acceptor: Option<TlsAcceptor>,
) {
  let mut stop = life.stop.subscribe();
  loop {
    let accepted = tokio::select! {
      biased; // once stop is set, no further connection is accepted
      _ = stop.wait_for(|s| *s) => break,
      accepted = listener.accept() => accepted,
    };
    let (stream, peer) = match accepted {
      Ok(conn) => conn,
      Err(e) => {
        // EMFILE / ENFILE keep failing at once while the backlog holds a connection: back off, as hyper-util does
        // (the stop signal waits at most this long). A connection that died before accept is not a resource error.
        if !matches!(
          e.kind(),
          io::ErrorKind::ConnectionAborted | io::ErrorKind::ConnectionReset
        ) {
          tokio::time::sleep(ACCEPT_BACKOFF).await;
        }
        continue;
      }
    };
    let _ = stream.set_nodelay(true);
    life.live.send_modify(|n| *n += 1);
    if let Some(acc) = acceptor.clone() {
      tokio::spawn(serve_tls(stream, peer, shared.clone(), life.clone(), acc));
    } else {
      tokio::spawn(serve_plain(stream, peer, shared.clone(), life.clone()));
    }
  }
  drop(listener);
  let _ = closed.send(());
}

enum Proto {
  H2(Bytes),
  H1(Bytes),
  Gone,
}

async fn peek_proto(io: &mut conn::Tracked, st: &Arc<ConnState>, t: &Arc<Timeouts>, life: &Arc<Lifecycle>) -> Proto {
  use tokio::io::AsyncReadExt;
  let (mut stop, mut close_all, mut idle_close) = (
    life.stop.subscribe(),
    life.close_all.subscribe(),
    life.close_idle.subscribe(),
  );
  if *stop.borrow_and_update() {
    return Proto::Gone;
  }
  let mut buf = [0u8; 4];
  let mut filled = 0usize;
  loop {
    let deadline = st.deadline(t, false);
    tokio::select! {
      _ = close_all.changed() => return Proto::Gone,
      _ = st.kill.notified() => return Proto::Gone,
      _ = stop.changed() => return Proto::Gone,
      _ = idle_close.changed() => return Proto::Gone,
      res = io.read(&mut buf[filled..]) => match res {
        Ok(0) | Err(_) => return Proto::Gone,
        Ok(n) => {
          filled += n;
          if !b"PRI ".starts_with(&buf[..filled]) {
            return Proto::H1(Bytes::copy_from_slice(&buf[..filled]));
          }
          if filled == 4 {
            return Proto::H2(Bytes::copy_from_slice(&buf[..4]));
          }
        }
      },
      _ = tokio::time::sleep_until(deadline.unwrap_or_else(tokio::time::Instant::now)), if deadline.is_some() => {
        if st.expired(t, false).is_some() {
          return Proto::Gone;
        }
      }
    }
  }
}

async fn serve_h2_io<I>(io: I, peer: SocketAddr, shared: Arc<Shared>, st: Arc<ConnState>, life: Arc<Lifecycle>)
where
  I: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
  st.set_h2();
  let (sh, st2) = (shared.clone(), st.clone());
  let svc = service_fn(move |req| guarded(handle(sh.clone(), st2.clone(), peer, None, req)));
  let conn = hyper::server::conn::http2::Builder::new(TokioExecutor::new()).serve_connection(TokioIo::new(io), svc);
  conn::serve(conn, |c| c.graceful_shutdown(), st, shared.timeouts.clone(), life).await;
}

async fn serve_tls(
  stream: tokio::net::TcpStream,
  peer: SocketAddr,
  shared: Arc<Shared>,
  life: Arc<Lifecycle>,
  acceptor: TlsAcceptor,
) {
  let st = ConnState::new();
  let io = conn::Tracked::from_parts(stream, st.clone());
  let Some(tls) = tls::handshake(acceptor, io, &st, &shared.timeouts, &life).await else {
    // Drop `io` before decrementing `life.live`, matching `conn::serve`.
    life.live.send_modify(|n| *n -= 1);
    return;
  };
  let alpn = tls.get_ref().1.alpn_protocol().map(<[u8]>::to_vec);
  if alpn.as_deref() == Some(b"h2") {
    Box::pin(serve_h2_io(tls, peer, shared, st, life)).await;
    return;
  }
  let (sh, st2) = (shared.clone(), st.clone());
  let svc = service_fn(move |req| guarded(handle(sh.clone(), st2.clone(), peer, None, req)));
  let mut builder = hyper::server::conn::http1::Builder::new();
  builder.max_buf_size(MAX_HEAD);
  let conn = builder.serve_connection(TokioIo::new(tls), svc);
  conn::serve(conn, |c| c.graceful_shutdown(), st, shared.timeouts.clone(), life).await;
}

async fn serve_plain(stream: tokio::net::TcpStream, peer: SocketAddr, shared: Arc<Shared>, life: Arc<Lifecycle>) {
  let st = ConnState::new();
  let mut io = conn::Tracked::from_parts(stream, st.clone());
  match Box::pin(peek_proto(&mut io, &st, &shared.timeouts, &life)).await {
    Proto::Gone => {
      drop(io);
      life.live.send_modify(|n| *n -= 1);
    }
    Proto::H2(prefix) => Box::pin(serve_h2_io(Prefixed::new(io, prefix), peer, shared, st, life)).await,
    Proto::H1(prefix) => serve_http1(io, prefix, peer, shared, st, life).await,
  }
}

enum H1Stop {
  Handoff,
  Done(hyper::Result<()>),
  Abort,
}

async fn drive_h1<I, S>(
  conn: &mut hyper::server::conn::http1::Connection<I, S>,
  handoff: &Mutex<Option<StreamHandoff>>,
  st: &Arc<ConnState>,
  t: &Arc<Timeouts>,
  life: &Arc<Lifecycle>,
  closing: &mut bool,
) -> H1Stop
where
  I: hyper::rt::Read + hyper::rt::Write + Unpin,
  S: hyper::service::HttpService<Incoming, ResBody = ResBody> + Unpin,
  S::Error: Into<Box<dyn std::error::Error + Send + Sync>>,
  S::Future: Unpin,
{
  let (mut stop, mut idle_close, mut close_all) = (
    life.stop.subscribe(),
    life.close_idle.subscribe(),
    life.close_all.subscribe(),
  );
  if *closing || *stop.borrow_and_update() {
    *closing = true;
    Pin::new(&mut *conn).graceful_shutdown();
  }
  loop {
    let deadline = st.deadline(t, *closing);
    tokio::select! {
      res = std::future::poll_fn(|cx| conn.poll_without_shutdown(cx)) => {
        return if panic::lock(handoff).is_some() { H1Stop::Handoff } else { H1Stop::Done(res) };
      }
      _ = close_all.changed() => return H1Stop::Abort,
      _ = st.kill.notified() => return H1Stop::Abort,
      _ = stop.changed(), if !*closing => {
        *closing = true;
        Pin::new(&mut *conn).graceful_shutdown();
      }
      _ = idle_close.changed() => {
        if st.is_idle() {
          *closing = true;
          Pin::new(&mut *conn).graceful_shutdown();
        }
      }
      _ = st.idle.notified() => {}
      _ = tokio::time::sleep_until(deadline.unwrap_or_else(tokio::time::Instant::now)), if deadline.is_some() => {
        match st.expired(t, *closing) {
          Some(conn::Expired::Headers) => return H1Stop::Abort,
          Some(conn::Expired::KeepAlive) => {
            *closing = true;
            Pin::new(&mut *conn).graceful_shutdown();
          }
          None => {}
        }
      }
    }
  }
}

fn combine_buf(first: Bytes, second: Bytes) -> Bytes {
  match (first.is_empty(), second.is_empty()) {
    (true, true) => Bytes::new(),
    (false, true) => first,
    (true, false) => second,
    (false, false) => {
      let mut out = Vec::with_capacity(first.len() + second.len());
      out.extend_from_slice(&first);
      out.extend_from_slice(&second);
      Bytes::from(out)
    }
  }
}

async fn discard_linger(io: &mut conn::Tracked) {
  use tokio::io::{AsyncReadExt, AsyncWriteExt};
  let _ = io.shutdown().await;
  let mut buf = vec![0u8; 4096];
  let mut total = 0usize;
  let _ = tokio::time::timeout(Duration::from_millis(200), async {
    while total < 1024 * 1024 {
      match io.read(&mut buf).await {
        Ok(0) | Err(_) => break,
        Ok(n) => total += n,
      }
    }
  })
  .await;
}

enum H1Phase {
  Handoff {
    io: conn::Tracked,
    prefix: Bytes,
    handoff: StreamHandoff,
  },
  Done,
}

async fn run_h1_phase(
  io: conn::Tracked,
  prefix: Bytes,
  peer: SocketAddr,
  shared: &Arc<Shared>,
  st: &Arc<ConnState>,
  life: &Arc<Lifecycle>,
  closing: &mut bool,
) -> H1Phase {
  let handoff = Arc::new(Mutex::new(None));
  let (sh, st2, ho) = (shared.clone(), st.clone(), handoff.clone());
  let svc = service_fn(move |req| Box::pin(guarded(handle(sh.clone(), st2.clone(), peer, Some(ho.clone()), req))));
  let mut builder = hyper::server::conn::http1::Builder::new();
  builder.max_buf_size(MAX_HEAD);
  let mut conn = builder.serve_connection(TokioIo::new(Prefixed::new(io, prefix)), svc);
  match drive_h1(&mut conn, &handoff, st, &shared.timeouts, life, closing).await {
    H1Stop::Handoff => {
      let Some(handoff) = panic::lock(&handoff).take() else {
        return H1Phase::Done;
      };
      let parts = conn.into_parts();
      let (io, extra) = parts.io.into_inner().into_parts();
      let prefix = combine_buf(raw_stream::detach_buf(parts.read_buf), extra);
      H1Phase::Handoff { io, prefix, handoff }
    }
    H1Stop::Done(Ok(())) => {
      // Half-close, then discard what is left of an unread upload: a close with unread input sends RST, and
      // macOS and Windows drop the reply the client has not read yet.
      discard_linger(&mut conn.into_parts().io.into_inner().into_inner()).await;
      H1Phase::Done
    }
    H1Stop::Done(Err(e)) if !e.is_user() => {
      let mut io = conn.into_parts().io.into_inner().into_inner();
      discard_linger(&mut io).await;
      H1Phase::Done
    }
    H1Stop::Done(Err(_)) | H1Stop::Abort => H1Phase::Done,
  }
}

async fn serve_http1(
  mut io: conn::Tracked,
  mut prefix: Bytes,
  peer: SocketAddr,
  shared: Arc<Shared>,
  st: Arc<ConnState>,
  life: Arc<Lifecycle>,
) {
  let mut closing = *life.stop.borrow();
  let mut close_all = life.close_all.subscribe();
  while let H1Phase::Handoff {
    io: next_io,
    prefix: mut next_prefix,
    handoff,
  } = Box::pin(run_h1_phase(io, prefix, peer, &shared, &st, &life, &mut closing)).await
  {
    let Some(next_io) = raw_stream::drive_tokio(
      next_io,
      handoff,
      &st,
      &life,
      &mut close_all,
      &mut closing,
      &mut next_prefix,
    )
    .await
    else {
      break;
    };
    io = next_io;
    prefix = next_prefix;
  }
  life.live.send_modify(|n| *n -= 1);
}

/// A panic while serving one request answers that client with 500; the connection task,
/// the other connections and the process carry on. The default hook has already logged it.
pub(crate) async fn guarded(fut: impl Future<Output = io::Result<Response<ResBody>>>) -> io::Result<Response<ResBody>> {
  // AssertUnwindSafe is sound: after a panic the future is dropped, never polled again, and
  // the only state it shares (`Shared`, the abort slot) is behind poison-tolerant locks.
  match AssertUnwindSafe(fut).catch_unwind().await {
    Ok(res) => res,
    Err(_) => {
      // On the libuv lane this runs on the V8 thread: the next ordinary native error must not read as a panic.
      panic::take_panic();
      Ok(left(plain(StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error")))
    }
  }
}

fn match_route(shared: &Shared, parts: &hyper::http::request::Parts) -> Option<(usize, Vec<(String, String)>)> {
  shared.routers.get(&parts.method).and_then(|r| {
    r.at(parts.uri.path()).ok().map(|m| {
      let params = m
        .params
        .iter()
        .map(|(k, v)| (k.to_owned(), v.to_owned()))
        .collect::<Vec<_>>();
      (*m.value, params)
    })
  })
}

/// Strips HTTP/1.1 connection-specific headers forbidden in HTTP/2 responses (RFC 9113 §8.2.2).
fn strip_h2_headers(headers: &mut hyper::HeaderMap) {
  if let hyper::header::Entry::Occupied(entry) = headers.entry(hyper::header::CONNECTION) {
    let (_, values) = entry.remove_entry_mult();
    let values: Vec<_> = values.collect();
    for val in values {
      if let Ok(list) = val.to_str() {
        for name in list.split(',').map(str::trim).filter(|n| !n.is_empty()) {
          if let Ok(hdr) = HeaderName::from_bytes(name.as_bytes()) {
            headers.remove(hdr);
          }
        }
      }
    }
  }
  for name in ["keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te"] {
    headers.remove(name);
  }
}

async fn handle(
  shared: Arc<Shared>,
  st: Arc<ConnState>,
  peer: SocketAddr,
  handoff: Option<Arc<Mutex<Option<StreamHandoff>>>>,
  req: hyper::Request<Incoming>,
) -> io::Result<Response<ResBody>> {
  let active = Active::new(&st);
  #[cfg(feature = "test-hooks")]
  panic::fire_connection();
  let (parts, body) = req.into_parts();
  if let Some(res) = refuse_method(&parts) {
    return Ok(left(res));
  }
  if let (Some(up), Some(slot)) = (shared.upgrade.get(), &handoff) {
    if upgrade::is_upgrade(&parts) {
      return Box::pin(serve_upgrade(&shared, up, slot, active, parts, peer)).await;
      // boxed: keeps `handle` small
    }
  }
  let h2 = parts.version == hyper::Version::HTTP_2;
  if h2 {
    st.set_h2();
  }
  let found = match_route(&shared, &parts);
  let mut native_miss = 0;
  if found.is_none() {
    if let Some(res) = shared.native.answer_inline(&parts, peer.ip()) {
      return Ok(left(res));
    }
    match run_stages(&shared.native, &parts).await {
      Ok(mut res) => {
        if h2 {
          strip_h2_headers(res.headers_mut());
        }
        return Ok(left(res));
      }
      Err(miss) => native_miss = miss,
    }
  }
  let Some((idx, params)) = found.or_else(|| shared.fallback.map(|f| (f, Vec::new()))) else {
    return Ok(left(plain(StatusCode::NOT_FOUND, "Not Found")));
  };
  let Some(body) = take_small_body(&shared, &st, &parts, body).await? else {
    return Ok(left(plain(StatusCode::REQUEST_TIMEOUT, "Request Timeout")));
  };
  if let Some(res) = shared.native.answer_with_body(&parts, &body) {
    return Ok(left(res));
  }
  let choice = shared.native.compressor().map(|_| Compressor::choose(&parts));
  let (is_h11, req_close, head_req) = StreamFlags::from_parts(&parts);
  let flags = StreamFlags::new(
    is_h11,
    req_close,
    head_req,
    !h2 && body.stream.as_ref().is_some_and(|b| !b.is_end_stream()),
  );
  let (tx, rx) = oneshot::channel();
  let mut guard = AbortGuard {
    slot: Arc::new(Mutex::new(AbortSlot::new(panic::read(&shared.abort_notify).clone()))),
    armed: true,
    _active: active,
  };
  let mut stack_input = None;
  let json = shared.native.json.as_ref().is_some_and(|route| {
    if route.text(&parts, &body).is_none() {
      return false;
    }
    if route.stack.is_none() {
      return true;
    }
    stack_input = route.stack_input(&parts, peer);
    stack_input.is_some()
  });
  let mut request =
    Request::new(parts, body, peer, params, tx, guard.slot.clone(), native_miss).with_encrypted(shared.encrypted);
  request.json_route = json;
  request.stack_input = stack_input;
  let status = dispatch_handle(&shared, idx, request);
  JS_DISPATCHES.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
  if status != Status::Ok {
    guard.armed = false;
    return Ok(left(plain(StatusCode::SERVICE_UNAVAILABLE, "Service Unavailable")));
  }
  await_outcome(&shared, &choice, flags, h2, handoff, rx, guard).await
}

/// RX-18: JS gets the request for its `upgrade` event; if it takes the socket, the connection leaves hyper.
async fn serve_upgrade(
  shared: &Shared,
  up: &UpgradeFn,
  slot: &Mutex<Option<StreamHandoff>>,
  active: Active,
  parts: hyper::http::request::Parts,
  peer: SocketAddr,
) -> io::Result<Response<ResBody>> {
  let (request, rx, mut guard) = upgrade::request(parts, peer, active, panic::read(&shared.abort_notify).clone());
  if up.call(request, ThreadsafeFunctionCallMode::NonBlocking) != Status::Ok {
    guard.armed = false;
    return Ok(left(plain(StatusCode::SERVICE_UNAVAILABLE, "Service Unavailable")));
  }
  Err(upgrade::handoff(rx.await, guard, |h| *panic::lock(slot) = Some(h)))
}

async fn await_outcome(
  shared: &Shared,
  choice: &Option<Choice>,
  flags: StreamFlags,
  h2: bool,
  handoff: Option<Arc<Mutex<Option<StreamHandoff>>>>,
  rx: oneshot::Receiver<Outcome>,
  mut guard: AbortGuard,
) -> io::Result<Response<ResBody>> {
  // The timeout covers the head only: a stream lives until the client or the handler ends it.
  let outcome = match shared.timeout {
    Some(t) => tokio::time::timeout(t, rx).await,
    None => Ok(rx.await),
  };
  if let Ok(Ok(Outcome::Stream(head, rx))) = outcome {
    if let Some(slot) = handoff {
      match stream_or_handoff(&shared.native, choice, flags, head, rx, guard) {
        Ok(h) => {
          *panic::lock(&slot) = Some(h);
          return Err(io::Error::other("raw-stream-handoff"));
        }
        Err(mut res) => {
          if h2 {
            strip_h2_headers(res.headers_mut());
          }
          return Ok(res);
        }
      }
    }
    let mut res = stream_response(&shared.native, choice, flags.head_req, head, rx, guard);
    if h2 {
      strip_h2_headers(res.headers_mut());
    }
    return Ok(res);
  }
  guard.armed = false;
  let mut res = match outcome {
    Ok(Ok(Outcome::Json(frame))) => shared.native.json_response(frame, choice.as_ref()).await,
    Ok(Ok(Outcome::Reply(reply))) => build_reply(&shared.native, choice.as_ref(), reply).await,
    // An Err from the service makes hyper drop the connection, as socket.destroy() does in Node.
    Ok(Ok(Outcome::Destroy)) => return Err(io::Error::new(io::ErrorKind::ConnectionAborted, "socket destroyed")),
    _ => plain(StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error"),
  };
  if h2 {
    strip_h2_headers(res.headers_mut());
  } else if flags.check_unread && AbortSlot::body_open(&guard.slot) {
    res
      .headers_mut()
      .insert(hyper::header::CONNECTION, HeaderValue::from_static("close"));
  }
  Ok(left(res))
}

pub(crate) struct StreamFlags {
  pub is_h11: bool,
  pub req_close: bool,
  pub head_req: bool,
  pub check_unread: bool,
}

impl StreamFlags {
  pub(crate) fn from_parts(parts: &hyper::http::request::Parts) -> (bool, bool, bool) {
    let is_h11 = parts.version == hyper::Version::HTTP_11;
    let req_close = parts.headers.get_all(hyper::header::CONNECTION).iter().any(|v| {
      v.to_str()
        .ok()
        .is_some_and(|s| s.split(',').any(|p| p.trim().eq_ignore_ascii_case("close")))
    });
    (is_h11, req_close, parts.method == Method::HEAD)
  }

  pub(crate) fn new(is_h11: bool, req_close: bool, head_req: bool, check_unread: bool) -> Self {
    Self {
      is_h11,
      req_close,
      head_req,
      check_unread,
    }
  }
}

fn dispatch_handle(shared: &Shared, idx: usize, req: Request) -> Status {
  let handlers = panic::read(&shared.handlers);
  match handlers.get(idx) {
    Some(h) => h.dispatch(req),
    None => Status::Closing,
  }
}

pub(crate) fn stream_or_handoff(
  native: &Native,
  choice: &Option<Choice>,
  flags: StreamFlags,
  head: Reply,
  rx: stream::Receiver,
  guard: AbortGuard,
) -> std::result::Result<StreamHandoff, Response<ResBody>> {
  let compressed = native
    .compressor()
    .filter(|_| head.compress)
    .is_some_and(|c| !c.stream_untouched(head.status, &head.headers));
  if flags.is_h11 && !flags.head_req && !compressed {
    match raw_stream::try_prepare_split(flags.req_close, &head, flags.head_req, flags.check_unread, rx, guard) {
      Ok(h) => return Ok(h),
      Err((rx, guard)) => return Err(stream_response(native, choice, flags.head_req, head, rx, guard)),
    }
  }
  Err(stream_response(native, choice, flags.head_req, head, rx, guard))
}

/// RX-08: the head as JS set it, the body from the stream channel (compressed per chunk when the
/// JS `compression()` layer ran). The abort guard moves into the body.
pub(crate) fn stream_response(
  native: &Native,
  choice: &Option<Choice>,
  head_req: bool,
  head: Reply,
  rx: stream::Receiver,
  guard: AbortGuard,
) -> Response<ResBody> {
  let (status, gzip) = (head.status, head.compress);
  let mut res = build(head);
  let enc = match (native.compressor().filter(|_| gzip), choice.as_ref()) {
    (Some(c), Some(choice)) => c.stream_encoding(choice, status, res.headers_mut()),
    _ => None,
  };
  let no_body = head_req || status < 200 || status == 204 || status == 304;
  let declared = res
    .headers()
    .get(hyper::header::CONTENT_LENGTH)
    .and_then(|v| v.to_str().ok()?.parse::<u64>().ok());
  let remaining = if no_body { Some(0) } else { declared };
  res.map(|_| ResBody::Right(Box::new(ChanBody::new(rx, enc.map(Box::new), guard, remaining))))
}

/// Reads the whole body now when a body stage wants it; otherwise leaves it to stream.
/// None: the body did not arrive within the request timeout (Node answers 408 too).
/// The body JS will see. `requestTimeout` bounds it: a buffered body past it gets 408, a
/// streamed one drops the connection (see `upload.rs`).
async fn take_small_body(
  shared: &Shared,
  st: &Arc<ConnState>,
  parts: &hyper::http::request::Parts,
  body: Incoming,
) -> io::Result<Option<RequestBody>> {
  let limit = shared.timeouts.request();
  if !body_stage::wants(&shared.native.bodies, parts) {
    return Ok(Some(RequestBody {
      stream: Some(body),
      prefix: Vec::new(),
      buffered: None,
      deadline: limit.map(|d| Deadline {
        at: tokio::time::Instant::now() + d,
        conn: st.clone(),
      }),
    }));
  }
  let collected = match limit {
    Some(d) => tokio::time::timeout(d, body.collect()).await,
    None => Ok(body.collect().await),
  };
  match collected {
    Err(_) => Ok(None),
    Ok(Ok(collected)) => Ok(Some(RequestBody {
      stream: None,
      prefix: Vec::new(),
      buffered: Some(collected.to_bytes()),
      deadline: None,
    })),
    Ok(Err(e)) => Err(io::Error::new(io::ErrorKind::ConnectionAborted, e)),
  }
}

/// Runs native stages in order. Ok = served without JS; Err = bitmask of static stages that
/// confirmed a miss, so their JS layers can skip the same lookup.
pub(crate) async fn run_stages(
  native: &Native,
  parts: &hyper::http::request::Parts,
) -> std::result::Result<Response<Full<Bytes>>, u32> {
  let (mut miss, mut bit, mut gzip, mut cors_seen) = (0u32, 0u32, None, None);
  for stage in &native.stages {
    match stage {
      Stage::Compress(c) => gzip = Some(c),
      Stage::Cors(spec) => {
        cors_seen = Some(spec);
        if let Some(res) = cors::preflight(spec, parts, native.powered_by) {
          return Ok(res);
        }
      }
      Stage::Static(stage) => {
        bit += 1;
        match static_files::serve(stage, parts, &native.mime, native.powered_by, cors_seen, gzip).await {
          static_files::Outcome::Served(res) => return Ok(res),
          static_files::Outcome::Miss => miss |= 1 << (bit - 1),
          static_files::Outcome::Pass => {}
        }
      }
    }
  }
  Err(miss)
}

async fn build_reply(native: &Native, choice: Option<&Choice>, reply: Reply) -> Response<Full<Bytes>> {
  let Some((c, choice)) = native.compressor().filter(|_| reply.compress).zip(choice) else {
    return build(reply);
  };
  let (head, body) = build_parts(reply);
  c.apply_parts(choice, head, body).await
}

pub(crate) fn build(reply: Reply) -> Response<Full<Bytes>> {
  let (head, body) = build_parts(reply);
  Response::from_parts(head, Full::new(body))
}

/// The reply's head and its body, apart.
pub(crate) fn build_parts(reply: Reply) -> (hyper::http::response::Parts, Bytes) {
  let mut res = Response::new(());
  *res.status_mut() = StatusCode::from_u16(reply.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
  let headers = res.headers_mut();
  // Reserve once for the prepared block and the common type, length and ETag.
  if let Some(fields) = &reply.fields {
    headers.reserve(fields.len() + 3);
  }
  for line in reply.headers.split('\n') {
    let Some((k, v)) = line.split_once(':') else { continue };
    if let (Ok(k), Ok(v)) = (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(v)) {
      headers.append(k, v);
    }
  }
  if let Some(fields) = reply.fields {
    for (name, value) in fields.iter() {
      headers.append(name.clone(), value.clone());
    }
  }
  if reply.etag != 0 {
    // Over the body as JS sent it, before any compression: the value Express computes in `res.send`.
    if let Ok(v) = HeaderValue::from_str(&crate::etag::etag(&reply.body, reply.etag == 1)) {
      headers.append(hyper::header::ETAG, v);
    }
  }
  (res.into_parts().0, reply.body)
}

pub(crate) fn plain(status: StatusCode, msg: &'static str) -> Response<Full<Bytes>> {
  let mut res = Response::new(Full::new(Bytes::from_static(msg.as_bytes())));
  *res.status_mut() = status;
  res.headers_mut().insert(
    hyper::header::CONTENT_TYPE,
    HeaderValue::from_static("text/plain; charset=utf-8"),
  );
  res
}

/// Node's `http.METHODS` (llhttp). Anything else, lower case included, gets 400 there before any JS runs.
#[rustfmt::skip]
const NODE_METHODS: &[&str] = &[
  "ACL", "BIND", "CHECKOUT", "CONNECT", "COPY", "DELETE", "HEAD", "LINK", "LOCK", "M-SEARCH", "MERGE", "MKACTIVITY",
  "MKCALENDAR", "MKCOL", "MOVE", "NOTIFY", "OPTIONS", "PATCH", "PROPFIND", "PROPPATCH", "PURGE", "PUT", "QUERY",
  "REBIND", "REPORT", "SEARCH", "SOURCE", "SUBSCRIBE", "TRACE", "UNBIND", "UNLINK", "UNLOCK", "UNSUBSCRIBE",
];

/// The 400 for an HTTP/1 request method Node would refuse (express-drift-4). `None` for every method Node accepts.
pub(crate) fn refuse_method(parts: &hyper::http::request::Parts) -> Option<Response<Full<Bytes>>> {
  let m = &parts.method;
  if parts.version == hyper::Version::HTTP_2 || *m == Method::GET || *m == Method::POST {
    return None;
  }
  if NODE_METHODS.contains(&m.as_str()) {
    return None;
  }
  let mut res = plain(StatusCode::BAD_REQUEST, "Bad Request");
  res
    .headers_mut()
    .insert(hyper::header::CONNECTION, HeaderValue::from_static("close"));
  Some(res)
}

#[cfg(test)]
mod tests {
  use std::{mem::size_of_val, sync::Arc};

  use super::{conn, peek_proto, ConnState, H1Phase, Lifecycle, Timeouts};

  #[test]
  fn json_response_owns_the_original_body_bytes() {
    let frame = format!("202{{\"label\":\"{}\"}}", "雪".repeat(4096));
    let original = frame[3..].as_ptr();
    let (head, body) = super::Native::default().json_parts(frame).unwrap();
    assert_eq!(head.status, 202);
    assert_eq!(body.as_ptr(), original);
    assert_eq!(head.headers["content-length"], body.len().to_string());
  }

  #[test]
  fn peek_proto_and_h1_phase_stay_compact() {
    let rt = tokio::runtime::Builder::new_current_thread()
      .enable_all()
      .build()
      .unwrap();
    let peek_size = rt.block_on(async {
      let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
      let addr = listener.local_addr().unwrap();
      let _client = tokio::net::TcpStream::connect(addr).await.unwrap();
      let (stream, _) = listener.accept().await.unwrap();
      let st = ConnState::new();
      let t = Arc::new(Timeouts::default());
      let life = Arc::new(Lifecycle::default());
      let mut io = conn::Tracked::from_parts(stream, st.clone());
      let fut = peek_proto(&mut io, &st, &t, &life);
      size_of_val(&fut)
    });
    let h1_phase_size = std::mem::size_of::<H1Phase>();
    assert!(peek_size <= 1024, "peek_proto future too large: {peek_size} bytes");
    assert!(h1_phase_size <= 256, "H1Phase too large: {h1_phase_size} bytes");
  }
}
