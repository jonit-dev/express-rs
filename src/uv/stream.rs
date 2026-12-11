//! `UvStream`: a libuv TCP handle as `hyper::rt::Read` / `Write`.
//!
//! Reads: libuv fills a shared scratch buffer, the read callback copies it into `Io::rbuf`, and
//! `poll_read` hands it to hyper. Reading stops while hyper has not consumed `HIGH_WATER` bytes.
//! Writes: `uv_try_write` first (the whole reply of a small request goes out in that one
//! syscall); the rest is copied into a request that owns its bytes until the write callback.
//! No waker is stored: every libuv event re-polls the connection (`Conn::drive`).
use std::{
  cell::{Cell, RefCell, UnsafeCell},
  io,
  pin::Pin,
  rc::Rc,
  sync::Arc,
  task::{Context, Poll},
};

use hyper::rt::{Read, ReadBufCursor, Write};

use super::{
  conn::{guarded, Conn},
  ffi::{self, Buf, Handle, Req},
};
use crate::conn::ConnState;

/// Bytes hyper may leave unread (or libuv may hold unwritten) before the lane pushes back.
const HIGH_WATER: usize = 64 * 1024;
const SCRATCH: usize = 64 * 1024;
/// Input a lingering connection discards (see `Conn::begin_linger`) before it closes anyway.
pub const LINGER_BYTES: usize = 4 * 1024 * 1024;

pub struct Io {
  tcp: *mut Handle,
  owner: *const Conn,
  rbuf: Vec<u8>,
  roff: usize,
  eof: bool,
  rerr: Option<io::Error>,
  reading: bool,
  inflight: usize,
  werr: Option<io::Error>,
  /// The connection is over and lingers: input is counted and dropped, hyper reads no more.
  discard: bool,
  discarded: usize,
  /// Any read/write error seen on this socket (sticky even after `rerr`/`werr` are taken).
  failed: bool,
  /// `Conn::close()` has called `uv_close` on `tcp`: no more `uv_*` calls on it.
  closed: Rc<Cell<bool>>,
  /// Feeds the connection's timers (RX-09 rules, see `crate::conn`).
  st: Arc<ConnState>,
}

pub type SharedIo = Rc<RefCell<Io>>;

impl Io {
  pub fn new(tcp: *mut Handle, st: Arc<ConnState>, closed: Rc<Cell<bool>>) -> Self {
    Self {
      tcp,
      owner: std::ptr::null(),
      rbuf: Vec::new(),
      roff: 0,
      eof: false,
      rerr: None,
      reading: false,
      inflight: 0,
      werr: None,
      discard: false,
      discarded: 0,
      failed: false,
      closed,
      st,
    }
  }

  pub fn set_owner(&mut self, owner: *const Conn) {
    self.owner = owner;
  }

  pub(crate) fn is_eof_or_failed(&self) -> bool {
    self.eof || self.failed
  }

  pub(crate) fn prepend_unread(&mut self, bytes: &[u8]) {
    if bytes.is_empty() {
      return;
    }
    if self.roff >= self.rbuf.len() {
      self.rbuf = bytes.to_vec();
    } else {
      let unread = &self.rbuf[self.roff..];
      let mut next = Vec::with_capacity(bytes.len() + unread.len());
      next.extend_from_slice(bytes);
      next.extend_from_slice(unread);
      self.rbuf = next;
    }
    self.roff = 0;
  }

  pub(crate) fn inflight(&self) -> usize {
    self.inflight
  }

  /// RX-18: input hyper has not taken (the bytes behind an upgrade request head, or what arrived since).
  pub(crate) fn has_unread(&self) -> bool {
    self.roff < self.rbuf.len()
  }

  /// Takes up to `max` unread bytes; once the buffer is empty, reading restarts.
  pub(crate) fn take_unread(&mut self, max: usize) -> Vec<u8> {
    if self.roff == 0 && self.rbuf.len() <= max {
      let out = std::mem::take(&mut self.rbuf); // all of it, unread: hand it over without a copy
      self.start_reading();
      return out;
    }
    let end = self.rbuf.len().min(self.roff + max);
    if self.roff == 0 && end == self.rbuf.len() {
      // All of it: hand the buffer over, no copy.
      self.start_reading();
      return std::mem::take(&mut self.rbuf);
    }
    let out = self.rbuf[self.roff..end].to_vec();
    self.roff = end;
    if self.roff == self.rbuf.len() {
      self.rbuf = Vec::new();
      self.roff = 0;
      self.start_reading();
    }
    out
  }

  /// The peer sent FIN.
  pub(crate) fn at_eof(&self) -> bool {
    self.eof
  }

  /// The error that ended the socket, if one did (read or write side).
  pub(crate) fn take_error(&mut self) -> Option<io::Error> {
    self.rerr.take().or_else(|| self.werr.take())
  }

  /// Switches to discarding input and keeps reading until the peer ends. False: the peer or handle is gone.
  pub fn discard_input(&mut self) -> bool {
    if self.closed.get() || self.eof || self.failed {
      return false;
    }
    self.discard = true;
    self.rbuf = Vec::new();
    self.roff = 0;
    self.start_reading();
    !self.eof && !self.failed
  }

  /// A lingering connection has nothing left to wait for: the peer ended or errored, or sent too much.
  pub fn linger_over(&self) -> bool {
    self.eof || self.failed || self.discarded > LINGER_BYTES
  }

  pub fn start_reading(&mut self) {
    if !self.discard && self.rbuf.len().saturating_sub(self.roff) >= HIGH_WATER {
      return;
    }
    if !self.closed.get() && !self.reading && !self.eof && !self.failed {
      // SAFETY: tcp is a live, initialised uv_tcp_t owned by this connection.
      let rc = unsafe { ffi::uv_read_start(self.tcp, on_alloc, on_read) };
      if rc < 0 {
        self.failed = true;
        self.rerr = Some(ffi::error(rc));
      }
      self.reading = rc >= 0;
    }
  }

  fn stop_reading(&mut self) {
    if self.reading {
      self.reading = false;
      if !self.closed.get() {
        // SAFETY: as start_reading.
        unsafe { ffi::uv_read_stop(self.tcp) };
      }
    }
  }

  fn on_read(&mut self, nread: isize, buf: *const Buf) {
    if nread > 0 {
      // SAFETY: libuv filled `nread` bytes at buf.base, our scratch buffer.
      let data = unsafe { std::slice::from_raw_parts((*buf).base.cast::<u8>(), nread as usize) };
      if self.discard {
        self.discarded += nread as usize;
        return;
      }
      self.st.note_read();
      // Drop what hyper already took, so the buffer holds unread bytes only (< HIGH_WATER + SCRATCH)
      // even when a pipelining client keeps it from ever draining to empty (agy RX-21 gate).
      if self.roff > 0 {
        self.rbuf.drain(..self.roff);
        self.roff = 0;
      }
      self.rbuf.extend_from_slice(data);
      if self.rbuf.len() - self.roff >= HIGH_WATER {
        self.stop_reading();
      }
    } else if nread == ffi::UV_EOF {
      self.eof = true;
      self.stop_reading();
    } else if nread < 0 {
      self.failed = true;
      self.rerr = Some(ffi::error(nread as _));
      self.stop_reading();
    }
  }

  fn queue_write(&mut self, data: &[u8]) -> io::Result<()> {
    if self.closed.get() {
      return Err(io::Error::new(io::ErrorKind::ConnectionAborted, "closed"));
    }
    // SAFETY: the request is zeroed memory of libuv's own size; it and `w` are freed only in on_write.
    unsafe {
      let size = ffi::uv_req_size(ffi::UV_WRITE);
      let req = ffi::alloc(size);
      let w = Box::into_raw(Box::new(WriteReq {
        req,
        size,
        data: data.to_vec(),
        owner: self.owner,
      }));
      ffi::uv_req_set_data(req, w.cast());
      let buf = Buf::new((*w).data.as_mut_ptr(), data.len());
      let rc = ffi::uv_write(req, self.tcp, &buf, 1, on_write);
      if rc < 0 {
        drop(Box::from_raw(w));
        ffi::free(req, size);
        self.failed = true;
        return Err(ffi::error(rc));
      }
    }
    self.inflight += data.len();
    Ok(())
  }

  /// Writes what the socket takes at once; the remainder goes to libuv's queue.
  pub(crate) fn write(&mut self, buf: &[u8]) -> io::Result<()> {
    if self.closed.get() {
      return Err(io::Error::new(io::ErrorKind::ConnectionAborted, "closed"));
    }
    let mut sent = 0;
    if self.inflight == 0 {
      let b = Buf::new(buf.as_ptr().cast_mut(), buf.len());
      // SAFETY: tcp is live; b points at `buf`, which outlives the call.
      let n = unsafe { ffi::uv_try_write(self.tcp, &b, 1) };
      match n {
        n if n > 0 => {
          sent = n as usize;
          self.st.note_write();
        }
        0 => {}
        ffi::UV_EAGAIN => {}
        n => {
          self.failed = true;
          return Err(ffi::error(n));
        }
      }
    }
    if sent < buf.len() {
      self.queue_write(&buf[sent..])?;
    }
    Ok(())
  }
}

struct WriteReq {
  req: *mut Req,
  size: usize,
  data: Vec<u8>,
  owner: *const Conn,
}

extern "C" fn on_write(req: *mut Req, status: i32) {
  // SAFETY: the data pointer is the Box leaked by queue_write; libuv calls this once per request.
  let w = unsafe { Box::from_raw(ffi::uv_req_get_data(req).cast::<WriteReq>()) };
  // The owner outlives its writes: uv_close cancels them (through this callback) before close_cb frees it.
  let owner = unsafe { &*w.owner };
  let r = super::contain(|| {
    // SAFETY: allocated by queue_write with the same size.
    unsafe { ffi::free(w.req, w.size) };
    owner.write_done(w.data.len(), status);
  });
  if r.is_err() {
    owner.close(); // a panic must never unwind into libuv; it ends only this connection
  }
}

thread_local! {
  static SCRATCH_BUF: UnsafeCell<Box<[u8]>> = UnsafeCell::new(vec![0; SCRATCH].into_boxed_slice());
}

extern "C" fn on_alloc(_: *mut Handle, _: usize, buf: *mut Buf) {
  // The read callback copies the bytes out before anything else runs, so one buffer serves every connection.
  // A panic hands libuv an empty buffer: it stops reading with UV_ENOBUFS, which ends only this connection.
  let base = super::contain(|| SCRATCH_BUF.with(|b| unsafe { (*b.get()).as_mut_ptr() }));
  // SAFETY: libuv passes a valid out-pointer.
  unsafe {
    *buf = match base {
      Ok(base) => Buf::new(base, SCRATCH),
      Err(_) => Buf::new(std::ptr::null_mut(), 0),
    }
  };
}

extern "C" fn on_read(h: *mut Handle, nread: isize, buf: *const Buf) {
  guarded(h, |conn| {
    #[cfg(feature = "test-hooks")]
    crate::panic::fire_uv_read();
    conn.io.borrow_mut().on_read(nread, buf);
    if nread > 0 && conn.direct_json() {
      return;
    }
    conn.drive();
  });
}

impl Conn {
  /// A write finished (or failed): free its share of the in-flight count, then re-poll (or abort on error).
  pub fn write_done(&self, len: usize, status: i32) {
    {
      let mut io = self.io.borrow_mut();
      io.inflight -= len;
      if status < 0 {
        io.failed = true;
        io.werr = Some(ffi::error(status));
      } else {
        io.st.note_write();
      }
    }
    if status < 0 {
      self.abort();
    } else {
      self.drive();
    }
  }
}

pub struct UvStream(pub SharedIo);

impl Read for UvStream {
  fn poll_read(self: Pin<&mut Self>, _: &mut Context<'_>, mut buf: ReadBufCursor<'_>) -> Poll<io::Result<()>> {
    let mut io = self.0.borrow_mut();
    if io.closed.get() {
      return Poll::Ready(Err(io::Error::new(io::ErrorKind::ConnectionAborted, "closed")));
    }
    if io.roff < io.rbuf.len() {
      let n = buf.remaining().min(io.rbuf.len() - io.roff);
      buf.put_slice(&io.rbuf[io.roff..io.roff + n]);
      io.roff += n;
      if io.roff == io.rbuf.len() {
        io.rbuf = Vec::new();
        io.roff = 0;
        io.start_reading();
      }
      return Poll::Ready(Ok(()));
    }
    if let Some(e) = io.rerr.take().or_else(|| io.werr.take()) {
      return Poll::Ready(Err(e));
    }
    if io.eof {
      return Poll::Ready(Ok(()));
    }
    if io.failed {
      return Poll::Ready(Err(io::Error::new(io::ErrorKind::ConnectionAborted, "failed")));
    }
    io.start_reading();
    // uv_read_start failed: no read callback will come, so report it now instead of parking.
    io.rerr.take().map_or(Poll::Pending, |e| Poll::Ready(Err(e)))
  }
}

impl Write for UvStream {
  fn poll_write(self: Pin<&mut Self>, _: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
    let mut io = self.0.borrow_mut();
    if io.closed.get() {
      return Poll::Ready(Err(io::Error::new(io::ErrorKind::ConnectionAborted, "closed")));
    }
    if let Some(e) = io.werr.take().or_else(|| io.rerr.take()) {
      return Poll::Ready(Err(e));
    }
    if io.failed {
      return Poll::Ready(Err(io::Error::new(io::ErrorKind::ConnectionAborted, "failed")));
    }
    // Backpressure: the write callback re-polls the connection once libuv has drained.
    if io.inflight >= HIGH_WATER {
      return Poll::Pending;
    }
    Poll::Ready(io.write(buf).map(|()| buf.len()))
  }

  fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<io::Result<()>> {
    Poll::Ready(Ok(()))
  }

  // The connection closes its handle once hyper finishes and the writes drained (`Conn::maybe_close`).
  fn poll_shutdown(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<io::Result<()>> {
    Poll::Ready(Ok(()))
  }
}
