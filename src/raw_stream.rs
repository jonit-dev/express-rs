//! RX-16: Zero-buffer HTTP/1.1 chunked stream handoff.
//!
//! Hyper's `http1::Connection` permanently holds ~16 KiB of read and write buffers per open stream.
//! For uncompressed HTTP/1.1 streams without `Content-Length` (SSE, long-lived token streams),
//! this module detaches the underlying socket from hyper, frees those buffers, and writes chunked
//! frames directly from `stream::Receiver`.
use std::{
  fmt::Write as _,
  future::Future,
  io::{self, Write as _},
  pin::Pin,
  sync::Arc,
  task::{Context, Poll},
};

use hyper::{
  body::Bytes,
  header::{HeaderName, HeaderValue},
  StatusCode,
};
use tokio::{
  io::{AsyncRead, AsyncWrite, AsyncWriteExt, ReadBuf},
  sync::watch,
};

use crate::{
  conn::{ConnState, Lifecycle, Tracked},
  request::{AbortGuard, Reply},
  stream,
};

pub struct StreamHandoff {
  pub head_bytes: Vec<u8>,
  pub rx: stream::Receiver,
  pub guard: AbortGuard,
  pub close_after: bool,
  /// RX-18: an upgraded connection. `rx` then carries raw bytes to the socket, and the reader feeds JS.
  pub upgrade: Option<crate::upgrade::Reader>,
}

struct HeadFlags {
  has_date: bool,
  has_te: bool,
  has_conn: bool,
  resp_close: bool,
}

/// Checks eligibility using pre-extracted HTTP/1.1 connection flags and pre-formats headers.
pub fn try_prepare_split(
  req_close: bool,
  head: &Reply,
  head_req: bool,
  check_unread: bool,
  rx: stream::Receiver,
  guard: AbortGuard,
) -> Result<StreamHandoff, (stream::Receiver, AbortGuard)> {
  let no_body = head_req || head.status < 200 || head.status == 204 || head.status == 304;
  if no_body || check_unread {
    return Err((rx, guard));
  }
  let Some((head_bytes, flags)) = format_head(head, req_close) else {
    return Err((rx, guard));
  };
  Ok(StreamHandoff {
    head_bytes,
    rx,
    guard,
    close_after: req_close || flags.resp_close,
    upgrade: None,
  })
}

fn has_close_token(raw: Option<&str>) -> bool {
  raw.is_some_and(|s| s.split(',').any(|p| p.trim().eq_ignore_ascii_case("close")))
}

fn format_head(head: &Reply, req_close: bool) -> Option<(Vec<u8>, HeadFlags)> {
  let code = StatusCode::from_u16(head.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
  let reason = code.canonical_reason().unwrap_or("");
  let mut out = Vec::with_capacity(256);
  let _ = write!(out, "HTTP/1.1 {} {}\r\n", code.as_u16(), reason);
  let mut flags = HeadFlags {
    has_date: false,
    has_te: false,
    has_conn: false,
    resp_close: false,
  };
  for line in head.headers.split('\n') {
    let Some((raw_k, raw_v)) = line.split_once(':') else {
      continue;
    };
    let (Ok(k), Ok(v)) = (HeaderName::from_bytes(raw_k.as_bytes()), HeaderValue::from_str(raw_v)) else {
      continue;
    };
    let name = k.as_str();
    if name == "content-length" {
      return None;
    }
    if name == "transfer-encoding" {
      if flags.has_te || !v.to_str().ok().is_some_and(|s| s.eq_ignore_ascii_case("chunked")) {
        return None;
      }
      flags.has_te = true;
    }
    if name == "date" {
      flags.has_date = true;
    }
    if name == "connection" {
      let is_close = has_close_token(v.to_str().ok());
      if req_close && !is_close {
        continue;
      }
      flags.has_conn = true;
      flags.resp_close |= is_close;
    }
    out.extend_from_slice(name.as_bytes());
    out.extend_from_slice(b": ");
    out.extend_from_slice(v.as_bytes());
    out.extend_from_slice(b"\r\n");
  }
  if !flags.has_date {
    let _ = write!(
      out,
      "date: {}\r\n",
      httpdate::fmt_http_date(std::time::SystemTime::now())
    );
  }
  if !flags.has_te {
    out.extend_from_slice(b"transfer-encoding: chunked\r\n");
  }
  if req_close && !flags.has_conn {
    out.extend_from_slice(b"connection: close\r\n");
  }
  out.extend_from_slice(b"\r\n");
  Some((out, flags))
}

/// Formats `{len:x}\r\n` onto a stack slice with zero heap allocation.
pub fn encode_chunk_header(len: usize, buf: &mut [u8; 20]) -> &[u8] {
  struct SliceWriter<'a> {
    buf: &'a mut [u8],
    pos: usize,
  }
  impl std::fmt::Write for SliceWriter<'_> {
    fn write_str(&mut self, s: &str) -> std::fmt::Result {
      let bytes = s.as_bytes();
      let end = self.pos + bytes.len();
      self.buf[self.pos..end].copy_from_slice(bytes);
      self.pos = end;
      Ok(())
    }
  }
  let mut w = SliceWriter { buf, pos: 0 };
  let _ = write!(w, "{len:x}\r\n");
  let end = w.pos;
  &buf[..end]
}

/// Drops hyper's large `BytesMut` allocation when `read_buf` is empty; copies only unread pipelined bytes.
pub fn detach_buf(buf: Bytes) -> Bytes {
  if buf.is_empty() {
    Bytes::new()
  } else {
    Bytes::copy_from_slice(&buf)
  }
}

/// Wraps a `Tracked` stream with unread pipelined bytes left by an earlier parser/handoff.
pub struct Prefixed {
  prefix: Bytes,
  io: Tracked,
}

impl Prefixed {
  pub(crate) fn new(io: Tracked, prefix: Bytes) -> Self {
    Self { prefix, io }
  }

  pub(crate) fn into_parts(self) -> (Tracked, Bytes) {
    (self.io, self.prefix)
  }

  pub(crate) fn into_inner(self) -> Tracked {
    self.io
  }
}

impl AsyncRead for Prefixed {
  fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
    if !self.prefix.is_empty() {
      let n = self.prefix.len().min(buf.remaining());
      buf.put_slice(&self.prefix.split_to(n));
      self.io.note_read();
      return Poll::Ready(Ok(()));
    }
    Pin::new(&mut self.io).poll_read(cx, buf)
  }
}

impl AsyncWrite for Prefixed {
  fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
    Pin::new(&mut self.io).poll_write(cx, buf)
  }

  fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
    Pin::new(&mut self.io).poll_flush(cx)
  }

  fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
    Pin::new(&mut self.io).poll_shutdown(cx)
  }
}

async fn write_chunk(io: &mut Tracked, bytes: &[u8]) -> bool {
  if bytes.is_empty() {
    return true;
  }
  let mut hdr_buf = [0u8; 20];
  let hdr = encode_chunk_header(bytes.len(), &mut hdr_buf);
  io.write_all(hdr).await.is_ok() && io.write_all(bytes).await.is_ok() && io.write_all(b"\r\n").await.is_ok()
}

async fn finish_raw(
  mut io: Tracked,
  mut guard: AbortGuard,
  close_after: bool,
  closing: bool,
  stopped: bool,
) -> Option<Tracked> {
  guard.armed = false;
  if io.write_all(b"0\r\n\r\n").await.is_err() || io.flush().await.is_err() {
    return None;
  }
  drop(guard);
  if close_after || closing || stopped {
    let _ = io.shutdown().await;
    return None;
  }
  Some(io)
}

async fn write_head(io: &mut Tracked, head_bytes: Vec<u8>) -> bool {
  io.write_all(&head_bytes).await.is_ok() && io.flush().await.is_ok()
}

const MAX_PREFETCH: usize = 16 * 1024;

fn drain_readable(stream: &tokio::net::TcpStream, prefix: &mut Bytes) -> bool {
  let mut buf = [0u8; 512];
  let mut out = if prefix.is_empty() { None } else { Some(prefix.to_vec()) };
  while out.as_ref().map_or(prefix.len(), Vec::len) < MAX_PREFETCH {
    let avail = MAX_PREFETCH - out.as_ref().map_or(prefix.len(), Vec::len);
    let cap = buf.len().min(avail);
    match stream.try_read(&mut buf[..cap]) {
      Ok(0) => return false,
      Ok(n) => out.get_or_insert_with(Vec::new).extend_from_slice(&buf[..n]),
      Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
      Err(_) => return false,
    }
  }
  if let Some(v) = out {
    *prefix = Bytes::from(v);
  }
  true
}

async fn race_write<F: Future<Output = bool>>(
  fut: F,
  close_all: &mut watch::Receiver<u64>,
  st: &ConnState,
  rx: &mut stream::Receiver,
) -> bool {
  if close_all.has_changed().unwrap_or(true) || rx.is_aborted() {
    return false;
  }
  tokio::select! {
    biased;
    _ = close_all.changed() => false,
    _ = st.kill.notified() => false,
    _ = rx.wait_abort() => false,
    ok = fut => ok,
  }
}

async fn race_finish(
  io: Tracked,
  guard: AbortGuard,
  close_after: bool,
  closing: bool,
  stopped: bool,
  close_all: &mut watch::Receiver<u64>,
  st: &ConnState,
) -> Option<Tracked> {
  if close_all.has_changed().unwrap_or(true) {
    return None;
  }
  tokio::select! {
    biased;
    _ = close_all.changed() => None,
    _ = st.kill.notified() => None,
    res = Box::pin(finish_raw(io, guard, close_after, closing, stopped)) => res,
  }
}

/// Drives an HTTP/1.1 chunked response directly on `Tracked` without hyper's 16 KiB buffers.
/// Returns `Some(io)` when keep-alive remains open after `0\r\n\r\n`, or `None` when closed/aborted.
pub async fn drive_tokio(
  mut io: Tracked,
  handoff: StreamHandoff,
  st: &Arc<ConnState>,
  life: &Arc<Lifecycle>,
  close_all: &mut watch::Receiver<u64>,
  closing: &mut bool,
  prefix: &mut Bytes,
) -> Option<Tracked> {
  if handoff.upgrade.is_some() {
    crate::upgrade::drive_tokio(io, std::mem::take(prefix), handoff, close_all).await;
    return None;
  }
  let StreamHandoff {
    head_bytes,
    mut rx,
    guard,
    close_after,
    ..
  } = handoff;
  if !race_write(Box::pin(write_head(&mut io, head_bytes)), close_all, st, &mut rx).await {
    return None;
  }
  let mut peek_buf = [0u8; 1];
  loop {
    tokio::select! {
      _ = close_all.changed() => return None,
      _ = st.kill.notified() => return None,
      res = io.inner().peek(&mut peek_buf), if prefix.is_empty() => match res {
        Ok(0) | Err(_) => return None,
        Ok(_) => if !drain_readable(io.inner(), prefix) { return None; }
      },
      res = io.inner().readable(), if !prefix.is_empty() && prefix.len() < MAX_PREFETCH => match res {
        Ok(()) => if !drain_readable(io.inner(), prefix) { return None; }
        Err(_) => return None,
      },
      chunk = rx.recv() => match chunk {
        Some(Ok(bytes)) => {
          if !race_write(Box::pin(write_chunk(&mut io, &bytes)), close_all, st, &mut rx).await {
            return None;
          }
          rx.release(bytes.len());
        }
        Some(Err(_)) => return None,
        None => {
          let stopped = *life.stop.borrow();
          return race_finish(io, guard, close_after, *closing, stopped, close_all, st).await;
        }
      },
    }
  }
}
