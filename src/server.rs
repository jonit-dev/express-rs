use std::{
  collections::HashMap,
  convert::Infallible,
  net::SocketAddr,
  sync::{mpsc, Arc, OnceLock, RwLock},
  time::Duration,
};

use http_body_util::Full;
use hyper::{
  body::{Bytes, Incoming},
  header::{HeaderName, HeaderValue},
  service::service_fn,
  Method, Response, StatusCode,
};
use hyper_util::{
  rt::{TokioExecutor, TokioIo},
  server::{conn::auto, graceful::GracefulShutdown},
};
use napi::{
  bindgen_prelude::*,
  threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode},
};
use napi_derive::napi;
use tokio::sync::{oneshot, watch};

use crate::request::{AbortGuard, Reply, Request};

type Handler = ThreadsafeFunction<Request, (), Request, Status, false>;

/// One Tokio runtime per process, shared by every server (test suites open thousands).
fn runtime() -> &'static tokio::runtime::Runtime {
  static RT: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
  RT.get_or_init(|| tokio::runtime::Builder::new_multi_thread().enable_all().build().expect("tokio runtime"))
}

struct Shared {
  routers: HashMap<Method, matchit::Router<usize>>,
  fallback: Option<usize>,
  // Cleared on close so the TSFNs release the Node event loop.
  handlers: RwLock<Vec<Handler>>,
  timeout: Duration,
}

#[napi]
pub struct RustServer {
  routers: HashMap<Method, matchit::Router<usize>>,
  handlers: Vec<Handler>,
  fallback: Option<usize>,
  timeout: Duration,
  shared: Option<Arc<Shared>>,
  shutdown: Option<watch::Sender<bool>>,
  /// Fires once the accept loop has dropped the listener (port free).
  closed: Option<mpsc::Receiver<()>>,
}

#[napi]
impl RustServer {
  /// `timeout_ms`: a handler that has not replied by then gets a 500.
  #[napi(constructor)]
  pub fn new(timeout_ms: Option<u32>) -> Self {
    Self {
      routers: HashMap::new(),
      handlers: Vec::new(),
      fallback: None,
      timeout: Duration::from_millis(timeout_ms.unwrap_or(300_000) as u64),
      shared: None,
      shutdown: None,
      closed: None,
    }
  }

  #[napi]
  pub fn add_route(&mut self, method: String, path: String, handler: Handler) -> Result<()> {
    if self.shared.is_some() {
      return Err(Error::from_reason("addRoute after listen"));
    }
    let method = Method::from_bytes(method.to_ascii_uppercase().as_bytes())
      .map_err(|e| Error::from_reason(e.to_string()))?;
    let idx = self.handlers.len();
    self
      .routers
      .entry(method)
      .or_default()
      .insert(to_matchit(&path), idx)
      .map_err(|e| Error::from_reason(e.to_string()))?;
    self.handlers.push(handler);
    Ok(())
  }

  /// Handler for every request no route matched (the Express shim's single entry point).
  #[napi]
  pub fn set_fallback(&mut self, handler: Handler) -> Result<()> {
    if self.shared.is_some() {
      return Err(Error::from_reason("setFallback after listen"));
    }
    self.fallback = Some(self.handlers.len());
    self.handlers.push(handler);
    Ok(())
  }

  /// Binds synchronously and returns the bound port.
  #[napi]
  pub fn listen(&mut self, port: u32, host: Option<String>) -> Result<u32> {
    if self.shared.is_some() {
      return Err(Error::from_reason("already listening"));
    }
    // Node's default host is `::`, dual-stack on Linux.
    let port = u16::try_from(port).map_err(|_| Error::from_reason(format!("port out of range: {port}")))?;
    let std_listener = std::net::TcpListener::bind((host.as_deref().unwrap_or("::"), port))?;
    std_listener.set_nonblocking(true)?;
    let bound = std_listener.local_addr()?.port() as u32;

    let shared = Arc::new(Shared {
      routers: std::mem::take(&mut self.routers),
      fallback: self.fallback,
      handlers: RwLock::new(std::mem::take(&mut self.handlers)),
      timeout: self.timeout,
    });
    let (tx, rx) = watch::channel(false);
    let (closed_tx, closed_rx) = mpsc::channel();
    let listener = {
      let _guard = runtime().enter();
      tokio::net::TcpListener::from_std(std_listener)?
    };
    runtime().spawn(accept_loop(listener, shared.clone(), rx, closed_tx));
    self.shared = Some(shared);
    self.shutdown = Some(tx);
    self.closed = Some(closed_rx);
    Ok(bound)
  }

  #[napi]
  pub fn close(&mut self) {
    self.handlers.clear();
    if let Some(tx) = self.shutdown.take() {
      let _ = tx.send(true);
    }
    if let Some(shared) = self.shared.take() {
      shared.handlers.write().unwrap().clear();
    }
    // Wait until the listener is dropped so the port can be reused at once.
    if let Some(closed) = self.closed.take() {
      let _ = closed.recv_timeout(Duration::from_secs(5));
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

async fn accept_loop(
  listener: tokio::net::TcpListener,
  shared: Arc<Shared>,
  mut stop: watch::Receiver<bool>,
  closed: mpsc::Sender<()>,
) {
  let graceful = GracefulShutdown::new();
  loop {
    tokio::select! {
      _ = stop.changed() => break,
      accepted = listener.accept() => {
        let Ok((stream, peer)) = accepted else { continue };
        let _ = stream.set_nodelay(true);
        let shared = shared.clone();
        let svc = service_fn(move |req| handle(shared.clone(), peer, req));
        let conn = auto::Builder::new(TokioExecutor::new())
          .serve_connection(TokioIo::new(stream), svc)
          .into_owned();
        let conn = graceful.watch(conn);
        tokio::spawn(async move {
          let _ = conn.await;
        });
      }
    }
  }
  drop(listener);
  let _ = closed.send(());
  // Like Node 19+ server.close(): finish in-flight requests, close idle keep-alive connections.
  graceful.shutdown().await;
}

async fn handle(
  shared: Arc<Shared>,
  peer: SocketAddr,
  req: hyper::Request<Incoming>,
) -> std::result::Result<Response<Full<Bytes>>, Infallible> {
  let (parts, body) = req.into_parts();
  let found = shared.routers.get(&parts.method).and_then(|r| {
    r.at(parts.uri.path()).ok().map(|m| {
      let params = m.params.iter().map(|(k, v)| (k.to_owned(), v.to_owned())).collect::<Vec<_>>();
      (*m.value, params)
    })
  });
  let Some((idx, params)) = found.or_else(|| shared.fallback.map(|f| (f, Vec::new()))) else {
    return Ok(plain(StatusCode::NOT_FOUND, "Not Found"));
  };

  let (tx, rx) = oneshot::channel();
  let mut guard = AbortGuard { slot: Default::default(), armed: true };
  let status = {
    let handlers = shared.handlers.read().unwrap();
    match handlers.get(idx) {
      Some(h) => h.call(Request::new(parts, body, peer, params, tx, guard.slot.clone()), ThreadsafeFunctionCallMode::NonBlocking),
      None => Status::Closing,
    }
  };
  if status != Status::Ok {
    guard.armed = false;
    return Ok(plain(StatusCode::SERVICE_UNAVAILABLE, "Service Unavailable"));
  }

  // A dropped sender (handler threw) or a timeout (handler never replied) both become 500.
  let outcome = tokio::time::timeout(shared.timeout, rx).await;
  guard.armed = false;
  match outcome {
    Ok(Ok(reply)) => Ok(build(reply)),
    _ => Ok(plain(StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error")),
  }
}

fn build(reply: Reply) -> Response<Full<Bytes>> {
  let mut res = Response::new(Full::new(reply.body));
  *res.status_mut() = StatusCode::from_u16(reply.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
  let headers = res.headers_mut();
  for line in reply.headers.split('\n') {
    let Some((k, v)) = line.split_once(':') else { continue };
    if let (Ok(k), Ok(v)) = (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(v)) {
      headers.append(k, v);
    }
  }
  res
}

fn plain(status: StatusCode, msg: &'static str) -> Response<Full<Bytes>> {
  let mut res = Response::new(Full::new(Bytes::from_static(msg.as_bytes())));
  *res.status_mut() = status;
  res
    .headers_mut()
    .insert(hyper::header::CONTENT_TYPE, HeaderValue::from_static("text/plain; charset=utf-8"));
  res
}
