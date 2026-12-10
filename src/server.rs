use std::{
  collections::HashMap,
  convert::Infallible,
  net::SocketAddr,
  sync::{Arc, RwLock},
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
  server::conn::auto,
};
use napi::{
  bindgen_prelude::*,
  threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode},
};
use napi_derive::napi;
use tokio::sync::{oneshot, watch};

use crate::request::{Reply, Request};

type Handler = ThreadsafeFunction<Request, (), Request, Status, false>;

struct Shared {
  routers: HashMap<Method, matchit::Router<usize>>,
  // Cleared on close so the TSFNs release the Node event loop.
  handlers: RwLock<Vec<Handler>>,
  timeout: Duration,
}

#[napi]
pub struct RustServer {
  routers: HashMap<Method, matchit::Router<usize>>,
  handlers: Vec<Handler>,
  timeout: Duration,
  shared: Option<Arc<Shared>>,
  shutdown: Option<watch::Sender<bool>>,
  runtime: Option<tokio::runtime::Runtime>,
}

#[napi]
impl RustServer {
  /// `timeout_ms`: a handler that has not replied by then gets a 500.
  #[napi(constructor)]
  pub fn new(timeout_ms: Option<u32>) -> Self {
    Self {
      routers: HashMap::new(),
      handlers: Vec::new(),
      timeout: Duration::from_millis(timeout_ms.unwrap_or(300_000) as u64),
      shared: None,
      shutdown: None,
      runtime: None,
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

  /// Binds synchronously and returns the bound port.
  #[napi]
  pub fn listen(&mut self, port: u32, host: Option<String>) -> Result<u32> {
    if self.shared.is_some() {
      return Err(Error::from_reason("already listening"));
    }
    let addr: SocketAddr = format!("{}:{}", host.as_deref().unwrap_or("0.0.0.0"), port)
      .parse()
      .map_err(|e: std::net::AddrParseError| Error::from_reason(e.to_string()))?;
    let std_listener = std::net::TcpListener::bind(addr)?;
    std_listener.set_nonblocking(true)?;
    let bound = std_listener.local_addr()?.port() as u32;

    let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build()?;
    let shared = Arc::new(Shared {
      routers: std::mem::take(&mut self.routers),
      handlers: RwLock::new(std::mem::take(&mut self.handlers)),
      timeout: self.timeout,
    });
    let (tx, rx) = watch::channel(false);
    let accept_shared = shared.clone();
    runtime.spawn(async move {
      let listener = tokio::net::TcpListener::from_std(std_listener).expect("tokio listener");
      accept_loop(listener, accept_shared, rx).await;
    });
    self.shared = Some(shared);
    self.shutdown = Some(tx);
    self.runtime = Some(runtime);
    Ok(bound)
  }

  #[napi]
  pub fn close(&mut self) {
    if let Some(tx) = self.shutdown.take() {
      let _ = tx.send(true);
    }
    if let Some(shared) = self.shared.take() {
      shared.handlers.write().unwrap().clear();
    }
    if let Some(rt) = self.runtime.take() {
      rt.shutdown_background();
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

async fn accept_loop(listener: tokio::net::TcpListener, shared: Arc<Shared>, mut stop: watch::Receiver<bool>) {
  loop {
    tokio::select! {
      _ = stop.changed() => return,
      accepted = listener.accept() => {
        let Ok((stream, _)) = accepted else { continue };
        let _ = stream.set_nodelay(true);
        let shared = shared.clone();
        tokio::spawn(async move {
          let svc = service_fn(move |req| handle(shared.clone(), req));
          let _ = auto::Builder::new(TokioExecutor::new())
            .serve_connection(TokioIo::new(stream), svc)
            .await;
        });
      }
    }
  }
}

async fn handle(shared: Arc<Shared>, req: hyper::Request<Incoming>) -> std::result::Result<Response<Full<Bytes>>, Infallible> {
  let (parts, _body) = req.into_parts();
  let found = shared.routers.get(&parts.method).and_then(|r| {
    r.at(parts.uri.path()).ok().map(|m| {
      let params = m.params.iter().map(|(k, v)| (k.to_owned(), v.to_owned())).collect::<Vec<_>>();
      (*m.value, params)
    })
  });
  let Some((idx, params)) = found else {
    return Ok(plain(StatusCode::NOT_FOUND, "Not Found"));
  };

  let (tx, rx) = oneshot::channel();
  let status = {
    let handlers = shared.handlers.read().unwrap();
    match handlers.get(idx) {
      Some(h) => h.call(Request::new(parts, params, tx), ThreadsafeFunctionCallMode::NonBlocking),
      None => Status::Closing,
    }
  };
  if status != Status::Ok {
    return Ok(plain(StatusCode::SERVICE_UNAVAILABLE, "Service Unavailable"));
  }

  // A dropped sender (handler threw) or a timeout (handler never replied) both become 500.
  match tokio::time::timeout(shared.timeout, rx).await {
    Ok(Ok(reply)) => Ok(build(reply)),
    _ => Ok(plain(StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error")),
  }
}

fn build(reply: Reply) -> Response<Full<Bytes>> {
  let mut res = Response::new(Full::new(reply.body));
  *res.status_mut() = StatusCode::from_u16(reply.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
  let headers = res.headers_mut();
  for pair in reply.headers.chunks_exact(2) {
    if let (Ok(k), Ok(v)) = (HeaderName::from_bytes(pair[0].as_bytes()), HeaderValue::from_str(&pair[1])) {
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
