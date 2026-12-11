//! RX-33: native WebSocket routes (`app.ws(path, (ws, req) => ...)`).
//!
//! Rust does the handshake answer, the framing (masking, fragments, UTF-8, ping/pong, the close handshake) and the
//! write queue. JS sees whole messages only, in batches: the receive side appends records to one `Hub` log that wakes
//! V8 once per idle period (the single-flight rule of `async_queue.rs`, RX-23); the send side is one `flush` call per
//! JS batch.
//! Both lanes reuse the RX-18 raw-socket drivers (`upgrade.rs`): the `Reader` of an upgraded connection runs the
//! `Codec` here instead of calling a JS sink, and the write channel carries frames.
//!
//! Event and output buffers share one record layout: `id: u32 LE`, `kind: u8`, `len: u32 LE`, then `len` bytes.
use std::{
  collections::HashMap,
  sync::{
    atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering},
    Arc, Mutex,
  },
};

use hyper::body::Bytes;
use napi::{
  bindgen_prelude::{Buffer, Result, ToNapiValue},
  sys,
  threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode},
  Status,
};
use napi_derive::napi;

use crate::{panic, stream, upgrade::Gate};

/// Largest message (all fragments together) a peer may send. Larger: close code 1009.
pub const MAX_MESSAGE: usize = 16 * 1024 * 1024;
/// Output bytes queued for one peer before its connection is cut (a peer that never reads).
pub const MAX_BUFFERED: usize = 64 * 1024 * 1024;
/// Input bytes waiting for JS before the sockets stop reading (TCP flow control then slows the senders).
const HIGH_PENDING: usize = 1024 * 1024;

const OP_TEXT: u8 = 1;
const OP_BINARY: u8 = 2;
const OP_CLOSE: u8 = 8;
const OP_PING: u8 = 9;
const OP_PONG: u8 = 10;

/// Output kind for a hard close (JS `terminate()`); the other kinds JS sends are frame opcodes.
const KIND_TERMINATE: u8 = 0;

// ---------------------------------------------------------------------------------------------------------------
// Framing

/// A decoded message or control frame, borrowed from the codec's buffers.
#[derive(Debug, PartialEq)]
pub enum Frame<'a> {
  Message {
    text: bool,
    data: &'a [u8],
  },
  Ping(&'a [u8]),
  Pong(&'a [u8]),
  /// `code` 1005: the peer sent no status.
  Close {
    code: u16,
    reason: &'a [u8],
  },
}

struct Head {
  fin: bool,
  op: u8,
  /// Header bytes including the mask key.
  hlen: usize,
  plen: usize,
}

/// The incremental reader of a client-to-server stream (RFC 6455 section 5).
#[derive(Default)]
pub struct Codec {
  buf: Vec<u8>,
  msg: Vec<u8>,
  /// Some(text): a fragmented message is open.
  open: Option<bool>,
  done: bool,
}

fn head(b: &[u8]) -> std::result::Result<Option<Head>, u16> {
  if b.len() < 2 {
    return Ok(None);
  }
  let op = b[0] & 0x0f;
  let fin = b[0] & 0x80 != 0;
  // Reserved bits, an unmasked client frame, a reserved opcode, a control frame with an extended length.
  if b[0] & 0x70 != 0 || b[1] & 0x80 == 0 || matches!(op, 3..=7 | 11..=15) || (op >= OP_CLOSE && b[1] & 0x7f > 125) {
    return Err(1002);
  }
  let (ext, plen) = match b[1] & 0x7f {
    126 if b.len() >= 4 => (2, u64::from(u16::from_be_bytes([b[2], b[3]]))),
    127 if b.len() >= 10 => {
      let mut n = [0u8; 8];
      n.copy_from_slice(&b[2..10]);
      (8, u64::from_be_bytes(n))
    }
    126 | 127 => return Ok(None),
    n => (0, u64::from(n)),
  };
  if (op >= OP_CLOSE && (!fin || plen > 125)) || plen >> 63 != 0 {
    return Err(1002);
  }
  let plen = usize::try_from(plen).map_err(|_| 1009u16)?;
  if plen > MAX_MESSAGE {
    return Err(1009);
  }
  Ok(Some(Head {
    fin,
    op,
    hlen: 2 + ext + 4,
    plen,
  }))
}

fn unmask(payload: &mut [u8], key: [u8; 4]) {
  let wide = u64::from_ne_bytes([key[0], key[1], key[2], key[3], key[0], key[1], key[2], key[3]]);
  let mut chunks = payload.chunks_exact_mut(8);
  for c in &mut chunks {
    let mut w = [0u8; 8];
    w.copy_from_slice(c);
    c.copy_from_slice(&(u64::from_ne_bytes(w) ^ wide).to_ne_bytes());
  }
  for (i, b) in chunks.into_remainder().iter_mut().enumerate() {
    *b ^= key[i & 3]; // 8 is a multiple of 4: the key phase is the same
  }
}

fn valid_close_code(code: u16) -> bool {
  matches!(code, 1000..=1003 | 1007..=1014 | 3000..=4999)
}

fn close_frame(p: &[u8]) -> std::result::Result<Frame<'_>, u16> {
  match p.len() {
    0 => Ok(Frame::Close {
      code: 1005,
      reason: &[],
    }),
    1 => Err(1002),
    _ => {
      let code = u16::from_be_bytes([p[0], p[1]]);
      if !valid_close_code(code) {
        return Err(1002);
      }
      if std::str::from_utf8(&p[2..]).is_err() {
        return Err(1007);
      }
      Ok(Frame::Close { code, reason: &p[2..] })
    }
  }
}

fn message(text: bool, data: &[u8]) -> std::result::Result<Frame<'_>, u16> {
  if text && std::str::from_utf8(data).is_err() {
    return Err(1007);
  }
  Ok(Frame::Message { text, data })
}

impl Codec {
  /// The data frame or control frame `op` with its unmasked payload: hands `out` a complete message or control
  /// frame. True: it was a Close.
  fn frame(&mut self, op: u8, fin: bool, p: &[u8], out: &mut impl FnMut(Frame<'_>)) -> std::result::Result<bool, u16> {
    let frame = match op {
      0 => {
        let text = self.open.ok_or(1002u16)?;
        if self.msg.len() + p.len() > MAX_MESSAGE {
          return Err(1009);
        }
        self.msg.extend_from_slice(p);
        if !fin {
          return Ok(false);
        }
        self.open = None;
        let done = message(text, &self.msg).map(&mut *out);
        self.msg.clear();
        return done.map(|()| false);
      }
      OP_TEXT | OP_BINARY if self.open.is_some() => return Err(1002),
      OP_TEXT | OP_BINARY if fin => message(op == OP_TEXT, p)?,
      OP_TEXT | OP_BINARY => {
        self.open = Some(op == OP_TEXT);
        self.msg.extend_from_slice(p);
        return Ok(false);
      }
      OP_CLOSE => close_frame(p)?,
      OP_PING => Frame::Ping(p),
      _ => Frame::Pong(p),
    };
    let closing = matches!(frame, Frame::Close { .. });
    out(frame);
    Ok(closing)
  }

  /// Takes bytes read from the socket and hands `out` the frames they complete. `Err(code)`: the peer broke the
  /// protocol; the frames before the break went to `out`, and the caller closes with `code`.
  pub fn feed(&mut self, data: Vec<u8>, out: &mut impl FnMut(Frame<'_>)) -> std::result::Result<(), u16> {
    if self.done {
      return Ok(());
    }
    if self.buf.is_empty() {
      self.buf = data; // the common case: one read, whole frames, no copy
    } else {
      self.buf.extend_from_slice(&data);
    }
    let mut pos = 0;
    let result = loop {
      let h = match head(&self.buf[pos..]) {
        Ok(Some(h)) => h,
        Ok(None) => break Ok(()),
        Err(code) => break Err(code),
      };
      if h.op == 0 && self.msg.len() + h.plen > MAX_MESSAGE {
        break Err(1009); // refused before the payload is buffered
      }
      let end = pos + h.hlen + h.plen;
      if self.buf.len() < end {
        break Ok(()); // no reserve: memory follows the bytes that arrived, not the length a header claims
      }
      let key_at = pos + h.hlen - 4;
      let key = [
        self.buf[key_at],
        self.buf[key_at + 1],
        self.buf[key_at + 2],
        self.buf[key_at + 3],
      ];
      let mut buf = std::mem::take(&mut self.buf);
      unmask(&mut buf[key_at + 4..end], key);
      let step = self.frame(h.op, h.fin, &buf[key_at + 4..end], out);
      self.buf = buf;
      pos = end;
      match step {
        Ok(true) => {
          self.done = true;
          break Ok(());
        }
        Ok(false) => {}
        Err(code) => break Err(code),
      }
    };
    self.buf.drain(..pos);
    result
  }
}

/// Appends one unmasked server frame.
pub fn frame_into(out: &mut Vec<u8>, op: u8, payload: &[u8]) {
  out.push(0x80 | op);
  match payload.len() {
    n if n < 126 => out.push(n as u8),
    n if n <= 0xffff => {
      out.push(126);
      out.extend_from_slice(&(n as u16).to_be_bytes());
    }
    n => {
      out.push(127);
      out.extend_from_slice(&(n as u64).to_be_bytes());
    }
  }
  out.extend_from_slice(payload);
}

// ---------------------------------------------------------------------------------------------------------------
// Handshake

const GUID: &[u8] = b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

fn base64(bytes: &[u8]) -> String {
  const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let mut s = String::with_capacity(bytes.len().div_ceil(3) * 4);
  for c in bytes.chunks(3) {
    let n = (u32::from(c[0]) << 16) | (u32::from(*c.get(1).unwrap_or(&0)) << 8) | u32::from(*c.get(2).unwrap_or(&0));
    for i in 0..4 {
      if i <= c.len() {
        s.push(char::from(T[(n >> (18 - 6 * i) & 63) as usize]));
      } else {
        s.push('=');
      }
    }
  }
  s
}

/// `Sec-WebSocket-Accept` for a client key (RFC 6455 section 4.2.2).
pub fn accept_key(key: &str) -> String {
  let mut ctx = ring::digest::Context::new(&ring::digest::SHA1_FOR_LEGACY_USE_ONLY);
  ctx.update(key.as_bytes());
  ctx.update(GUID);
  base64(ctx.finish().as_ref())
}

/// A client key is 16 bytes in base64: 22 alphabet characters and `==`.
fn valid_key(k: &str) -> bool {
  let b = k.as_bytes();
  b.len() == 24
    && b[22..] == *b"=="
    && b[..22]
      .iter()
      .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'+' | b'/'))
}

/// The `101` answer for a valid handshake: GET, `Upgrade: websocket`, version 13, a 16-byte base64 key. The first
/// offered subprotocol is chosen, as `ws` does without `handleProtocols`.
pub fn handshake(is_get: bool, header: impl Fn(&str) -> Option<String>) -> Option<Vec<u8>> {
  let upgrade = header("upgrade").is_some_and(|v| v.trim().eq_ignore_ascii_case("websocket"));
  let key = header("sec-websocket-key").filter(|k| valid_key(k.trim()))?;
  if !is_get || !upgrade || header("sec-websocket-version").as_deref().map(str::trim) != Some("13") {
    return None;
  }
  let mut res = format!(
    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {}\r\n",
    accept_key(key.trim())
  );
  let offered = header("sec-websocket-protocol");
  if let Some(first) = offered.as_deref().and_then(|v| v.split(',').next()).map(str::trim) {
    if !first.is_empty() && !first.contains(['\r', '\n']) {
      res.push_str("Sec-WebSocket-Protocol: ");
      res.push_str(first);
      res.push_str("\r\n");
    }
  }
  res.push_str("\r\n");
  Some(res.into_bytes())
}

// ---------------------------------------------------------------------------------------------------------------
// Connections and the hub

/// JS side of the wake: it receives the batch buffer, as `lib/batch.js` `drive` expects.
pub type WsFn = ThreadsafeFunction<WsBatch, (), WsBatch, Status, false, true>;

/// The records JS has not taken yet, already in the buffer layout JS reads: id u32 LE, kind u8 (a data opcode, 9 ping,
/// 10 pong, 8 close with code and reason as data), length u32 LE, payload. `idle`: JS will not pull again by itself,
/// so the next record must wake it.
struct Log {
  buf: Vec<u8>,
  idle: bool,
}

pub struct Hub {
  log: Mutex<Log>,
  wake: Mutex<Option<WsFn>>,
  /// Input bytes queued for JS.
  pending: AtomicUsize,
  /// Sockets that stopped reading until JS takes the queue.
  parked: Mutex<Vec<Arc<Gate>>>,
  conns: Mutex<HashMap<u32, Arc<WsConn>>>,
  next_id: AtomicU32,
}

/// The shared side of one connection: JS writes frames into it, the lane writes them to the socket.
pub struct WsConn {
  pub id: u32,
  tx: Mutex<Option<stream::Sender>>,
  gate: Arc<Gate>,
  close_sent: AtomicBool,
}

impl WsConn {
  /// Queues bytes for the peer. A peer more than `MAX_BUFFERED` behind is cut off.
  fn write(&self, bytes: Vec<u8>) {
    self.queue(bytes, false);
  }

  /// `close`: these bytes are our Close frame. The check against `close_sent` happens under the channel lock, so a frame
  /// from another thread cannot land behind our Close frame.
  fn queue(&self, bytes: Vec<u8>, close: bool) {
    let over = {
      let tx = panic::lock(&self.tx);
      let Some(tx) = tx.as_ref() else { return };
      if self.close_sent.load(Ordering::Acquire) {
        return; // a second Close frame, or a frame after the Close frame
      }
      if close {
        self.close_sent.store(true, Ordering::Release);
      }
      tx.write(Bytes::from(bytes));
      tx.queued() > MAX_BUFFERED
    };
    if over {
      self.kill();
    }
  }

  fn write_frame(&self, op: u8, payload: &[u8]) {
    let mut f = Vec::with_capacity(payload.len() + 10);
    frame_into(&mut f, op, payload);
    self.write(f);
  }

  /// Sends our Close frame once; data and pings after it are dropped.
  fn send_close(&self, payload: &[u8]) {
    let mut f = Vec::with_capacity(payload.len() + 10);
    frame_into(&mut f, OP_CLOSE, payload);
    self.queue(f, true);
  }

  /// The queued bytes go out, then the connection closes (FIN, and no more reads).
  fn finish(&self) {
    drop(panic::lock(&self.tx).take());
    self.gate.close();
  }

  /// Drops what is queued and resets the connection.
  fn kill(&self) {
    if let Some(tx) = panic::lock(&self.tx).take() {
      tx.abort();
    }
    self.gate.close();
  }

  fn buffered(&self) -> usize {
    panic::lock(&self.tx).as_ref().map_or(0, stream::Sender::queued)
  }
}

impl Hub {
  fn new(wake: WsFn) -> Self {
    Self {
      log: Mutex::new(Log {
        buf: Vec::new(),
        idle: true,
      }),
      wake: Mutex::new(Some(wake)),
      pending: AtomicUsize::new(0),
      parked: Mutex::new(Vec::new()),
      conns: Mutex::new(HashMap::new()),
      next_id: AtomicU32::new(1),
    }
  }

  /// Appends one record. The first record into an idle log wakes V8 (one TSFN call); JS then pulls the rest itself.
  fn push(self: &Arc<Self>, id: u32, kind: u8, data: &[u8]) {
    let wake = {
      let mut log = panic::lock(&self.log);
      log.buf.extend_from_slice(&id.to_le_bytes());
      log.buf.push(kind);
      log.buf.extend_from_slice(&(data.len() as u32).to_le_bytes());
      log.buf.extend_from_slice(data);
      self.pending.store(log.buf.len(), Ordering::Release);
      std::mem::replace(&mut log.idle, false)
    };
    if !wake {
      return;
    }
    let sent = panic::lock(&self.wake)
      .as_ref()
      .is_some_and(|w| w.call(WsBatch(self.clone()), ThreadsafeFunctionCallMode::NonBlocking) == Status::Ok);
    if !sent {
      let mut log = panic::lock(&self.log); // closing: nobody takes these
      log.buf.clear();
      log.idle = true;
      self.pending.store(0, Ordering::Release);
    }
  }

  /// Everything queued, as one buffer (empty makes JS idle again); reads resume on the sockets that paused for it.
  fn take(&self) -> Vec<u8> {
    let out = {
      let mut log = panic::lock(&self.log);
      log.idle = log.buf.is_empty();
      self.pending.store(0, Ordering::Release);
      std::mem::take(&mut log.buf)
    };
    let parked = std::mem::take(&mut *panic::lock(&self.parked));
    parked.iter().for_each(|g| g.pull());
    out
  }

  /// Registers a connection that answers with `response` (the 101) first, and returns it with the lane's half.
  pub fn open(self: &Arc<Self>, response: Vec<u8>) -> (Arc<WsConn>, crate::upgrade::Taken) {
    let (tx, rx) = stream::channel();
    let gate = Arc::new(Gate::default());
    let id = self.next_id.fetch_add(1, Ordering::Relaxed);
    let conn = Arc::new(WsConn {
      id,
      tx: Mutex::new(Some(tx)),
      gate: gate.clone(),
      close_sent: AtomicBool::new(false),
    });
    conn.write(response);
    panic::lock(&self.conns).insert(id, conn.clone());
    gate.pull(); // reading starts at once: JS never pulls
    let read = WsRead::new(conn.clone(), self.clone());
    (conn, crate::upgrade::Taken::ws(rx, gate, read))
  }

  pub fn forget(&self, id: u32) {
    panic::lock(&self.conns).remove(&id);
  }

  /// Applies one flush buffer from JS: frames to the peers, in order.
  fn apply(&self, mut buf: &[u8]) {
    let conns = panic::lock(&self.conns);
    let mut run: Option<(Arc<WsConn>, Vec<u8>)> = None;
    let flush = |run: &mut Option<(Arc<WsConn>, Vec<u8>)>| {
      if let Some((conn, bytes)) = run.take() {
        conn.write(bytes);
      }
    };
    while buf.len() >= 9 {
      let id = u32::from_le_bytes([buf[0], buf[1], buf[2], buf[3]]);
      let kind = buf[4];
      let len = u32::from_le_bytes([buf[5], buf[6], buf[7], buf[8]]) as usize;
      let Some(payload) = buf.get(9..9 + len) else { break };
      buf = &buf[9 + len..];
      if run.as_ref().is_some_and(|(c, _)| c.id != id) {
        flush(&mut run);
      }
      let Some(conn) = conns.get(&id) else { continue };
      if matches!(kind, KIND_TERMINATE | OP_CLOSE) {
        flush(&mut run); // frames queued before a close go out before it
      }
      match kind {
        KIND_TERMINATE => conn.kill(),
        OP_CLOSE => conn.send_close(payload),
        OP_TEXT | OP_BINARY | OP_PING | OP_PONG if !conn.close_sent.load(Ordering::Acquire) => {
          let (_, bytes) = run.get_or_insert_with(|| (conn.clone(), Vec::with_capacity(len + 10)));
          frame_into(bytes, kind, payload);
        }
        _ => {}
      }
    }
    flush(&mut run);
  }
}

/// The receive half of a connection, run by the lane's `Reader` on whatever thread reads the socket.
pub struct WsRead {
  codec: Codec,
  sink: Sink,
}

/// Where decoded frames go: the hub for JS, the connection for replies.
struct Sink {
  conn: Arc<WsConn>,
  hub: Arc<Hub>,
  /// The close event went to JS.
  closed: bool,
}

impl WsRead {
  pub fn new(conn: Arc<WsConn>, hub: Arc<Hub>) -> Self {
    Self {
      codec: Codec::default(),
      sink: Sink {
        conn,
        hub,
        closed: false,
      },
    }
  }

  pub fn data(&mut self, bytes: Vec<u8>) {
    let Self { codec, sink } = self;
    if let Err(code) = codec.feed(bytes, &mut |f| sink.frame(f)) {
      sink.conn.send_close(&code.to_be_bytes());
      sink.emit_close(code, &[]);
      sink.conn.finish();
    }
    let (conn, hub) = (&sink.conn, &sink.hub);
    if hub.pending.load(Ordering::Acquire) < HIGH_PENDING {
      conn.gate.pull();
    } else {
      panic::lock(&hub.parked).push(conn.gate.clone());
      if hub.pending.load(Ordering::Acquire) < HIGH_PENDING {
        conn.gate.pull(); // JS took the queue meanwhile: nobody would unpark this one
      }
    }
  }

  /// The connection is gone without a Close frame (a FIN, a reset, a server shutdown).
  pub fn lost(&mut self) {
    self.sink.emit_close(1006, &[]);
    self.sink.conn.finish();
  }
}

impl Sink {
  fn frame(&mut self, frame: Frame<'_>) {
    let id = self.conn.id;
    match frame {
      Frame::Message { text, data } => self.hub.push(id, if text { OP_TEXT } else { OP_BINARY }, data),
      Frame::Ping(data) => {
        if !self.conn.close_sent.load(Ordering::Acquire) {
          self.conn.write_frame(OP_PONG, data);
        }
        self.hub.push(id, OP_PING, data);
      }
      Frame::Pong(data) => self.hub.push(id, OP_PONG, data),
      Frame::Close { code, reason } => {
        // The echo carries the peer's status; our own Close frame (JS closed first) already went out.
        let echo = if code == 1005 {
          Vec::new()
        } else {
          [&code.to_be_bytes()[..], reason].concat()
        };
        self.conn.send_close(&echo);
        self.emit_close(code, reason);
        self.conn.finish();
      }
    }
  }

  fn emit_close(&mut self, code: u16, reason: &[u8]) {
    if !std::mem::replace(&mut self.closed, true) {
      self
        .hub
        .push(self.conn.id, OP_CLOSE, &[&code.to_be_bytes()[..], reason].concat());
      self.hub.forget(self.conn.id);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// napi surface

/// The queue as the JS entry sees it: taken when the TSFN callback converts the argument, on the V8 thread.
pub struct WsBatch(Arc<Hub>);

impl ToNapiValue for WsBatch {
  unsafe fn to_napi_value(env: sys::napi_env, batch: Self) -> Result<sys::napi_value> {
    Buffer::to_napi_value(env, Buffer::from(batch.0.take()))
  }
}

/// One server's WebSocket hub, as JS holds it: its own event queue and wake function (so each isolate's server wakes
/// its own thread), the `take()` for the `setImmediate` pull loop of `lib/batch.js` `drive`, and the send side.
#[napi]
pub struct WsQueue {
  hub: Arc<Hub>,
}

impl WsQueue {
  pub fn hub(&self) -> &Arc<Hub> {
    &self.hub
  }
}

#[napi]
impl WsQueue {
  /// Every queued event, as one buffer (empty: JS is idle again and the next event wakes it).
  #[napi(catch_unwind)]
  pub fn take(&self) -> Buffer {
    Buffer::from(self.hub.take())
  }

  /// Frames for the peers: one buffer of records, written in order. Unknown connections are skipped.
  #[napi(catch_unwind)]
  pub fn flush(&self, records: &[u8]) {
    self.hub.apply(records);
  }

  /// The server is closed: drops the wake function, which holds the JS hub that holds this queue (a cycle V8 cannot see).
  #[napi(catch_unwind)]
  pub fn close(&self) {
    drop(panic::lock(&self.hub.wake).take());
  }

  /// Bytes queued for the peer and not yet written to its socket.
  #[napi(catch_unwind)]
  pub fn buffered(&self, id: u32) -> f64 {
    panic::lock(&self.hub.conns)
      .get(&id)
      .map_or(0.0, |c| c.buffered() as f64)
  }
}

/// Starts a WebSocket hub for one server; `handler` receives the event buffer.
#[napi(catch_unwind, ts_args_type = "handler: (batch: Buffer) => void")]
pub fn ws_init(handler: WsFn) -> WsQueue {
  WsQueue {
    hub: Arc::new(Hub::new(handler)),
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[derive(Debug, PartialEq)]
  enum Item {
    Message { text: bool, data: Vec<u8> },
    Ping(Vec<u8>),
    Pong(Vec<u8>),
    Close { code: u16, reason: Vec<u8> },
  }

  impl From<Frame<'_>> for Item {
    fn from(f: Frame<'_>) -> Self {
      match f {
        Frame::Message { text, data } => Item::Message {
          text,
          data: data.to_vec(),
        },
        Frame::Ping(d) => Item::Ping(d.to_vec()),
        Frame::Pong(d) => Item::Pong(d.to_vec()),
        Frame::Close { code, reason } => Item::Close {
          code,
          reason: reason.to_vec(),
        },
      }
    }
  }

  fn masked(op: u8, fin: bool, payload: &[u8]) -> Vec<u8> {
    let key = [0x12, 0x34, 0x56, 0x78];
    let mut f = vec![if fin { 0x80 } else { 0 } | op];
    match payload.len() {
      n if n < 126 => f.push(0x80 | n as u8),
      n if n <= 0xffff => f.extend([0x80 | 126, (n >> 8) as u8, n as u8]),
      n => {
        f.push(0x80 | 127);
        f.extend((n as u64).to_be_bytes());
      }
    }
    f.extend(key);
    f.extend(payload.iter().enumerate().map(|(i, b)| b ^ key[i & 3]));
    f
  }

  fn feed_all(c: &mut Codec, chunks: &[Vec<u8>]) -> (Vec<Item>, std::result::Result<(), u16>) {
    let mut out = Vec::new();
    let mut res = Ok(());
    for ch in chunks {
      res = c.feed(ch.clone(), &mut |f| out.push(f.into()));
    }
    (out, res)
  }

  #[test]
  fn accept_key_matches_the_rfc_example() {
    assert_eq!(accept_key("dGhlIHNhbXBsZSBub25jZQ=="), "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
    assert_eq!(base64(b"a"), "YQ==");
    assert_eq!(base64(b"ab"), "YWI=");
    assert_eq!(base64(b"abc"), "YWJj");
  }

  #[test]
  fn text_binary_and_lengths_round_trip_at_any_split() {
    for len in [0usize, 1, 125, 126, 300, 65_535, 65_536, 70_000] {
      let payload: Vec<u8> = (0..len).map(|i| b'a' + (i % 26) as u8).collect();
      let wire = [masked(OP_TEXT, true, &payload), masked(OP_BINARY, true, &payload)].concat();
      for step in [wire.len(), 7, 1] {
        if step == 1 && len > 300 {
          continue; // byte by byte is only worth it for the small ones
        }
        let chunks: Vec<Vec<u8>> = wire.chunks(step).map(<[u8]>::to_vec).collect();
        let (out, res) = feed_all(&mut Codec::default(), &chunks);
        assert_eq!(res, Ok(()), "len {len} step {step}");
        assert_eq!(
          out,
          vec![
            Item::Message {
              text: true,
              data: payload.clone()
            },
            Item::Message {
              text: false,
              data: payload.clone()
            }
          ],
          "len {len} step {step}"
        );
      }
    }
  }

  #[test]
  fn fragments_join_and_a_ping_may_sit_between() {
    let wire = [
      masked(OP_TEXT, false, b"hel"),
      masked(OP_PING, true, b"p"),
      masked(0, false, b"lo "),
      masked(0, true, b"world"),
    ]
    .concat();
    let (out, res) = feed_all(&mut Codec::default(), &[wire]);
    assert_eq!(res, Ok(()));
    assert_eq!(
      out,
      vec![
        Item::Ping(b"p".to_vec()),
        Item::Message {
          text: true,
          data: b"hello world".to_vec()
        }
      ]
    );
  }

  #[test]
  fn utf8_split_across_fragments_is_valid_and_bad_bytes_are_1007() {
    let euro = "€".as_bytes();
    let wire = [masked(OP_TEXT, false, &euro[..1]), masked(0, true, &euro[1..])].concat();
    let (out, res) = feed_all(&mut Codec::default(), &[wire]);
    assert_eq!((res, out.len()), (Ok(()), 1));
    let (_, res) = feed_all(&mut Codec::default(), &[masked(OP_TEXT, true, &[0xff, 0xfe])]);
    assert_eq!(res, Err(1007));
    let (_, res) = feed_all(&mut Codec::default(), &[masked(OP_BINARY, true, &[0xff, 0xfe])]);
    assert_eq!(res, Ok(()), "binary is not checked");
  }

  #[test]
  fn protocol_breaks_give_the_close_code() {
    let cases: [(&str, Vec<u8>, u16); 8] = [
      ("unmasked", [vec![0x81, 0x01], b"x".to_vec()].concat(), 1002),
      (
        "rsv1",
        masked(OP_TEXT, true, b"x")
          .iter()
          .enumerate()
          .map(|(i, b)| if i == 0 { b | 0x40 } else { *b })
          .collect(),
        1002,
      ),
      ("opcode 3", masked(3, true, b"x"), 1002),
      ("fragmented ping", masked(OP_PING, false, b"x"), 1002),
      ("long ping", masked(OP_PING, true, &[0; 126]), 1002),
      ("stray continuation", masked(0, true, b"x"), 1002),
      (
        "text inside a fragmented message",
        [masked(OP_TEXT, false, b"a"), masked(OP_TEXT, true, b"b")].concat(),
        1002,
      ),
      ("too big", vec![0x82, 0xff, 0, 0, 0, 1, 0, 0, 0, 0], 1009),
    ];
    for (name, wire, code) in cases {
      assert_eq!(feed_all(&mut Codec::default(), &[wire]).1, Err(code), "{name}");
    }
    // A control frame may not use the extended length form, even for a short payload.
    assert_eq!(
      feed_all(&mut Codec::default(), &[vec![0x89, 0xfe, 0, 2, 1, 2, 3, 4, 5, 6]]).1,
      Err(1002)
    );
    // A continuation that would pass the limit is refused before its payload arrives.
    let mut c = Codec::default();
    let first = masked(OP_BINARY, false, &vec![0; 10_000_000]);
    assert_eq!(feed_all(&mut c, &[first]).1, Ok(()));
    assert_eq!(
      feed_all(&mut c, &[vec![0x80, 0xff, 0, 0, 0, 0, 0, 0x80, 0, 0]]).1,
      Err(1009)
    );
    // A length with the top bit set is a protocol error, not a huge message.
    assert_eq!(
      feed_all(&mut Codec::default(), &[vec![0x82, 0xff, 0x80, 0, 0, 0, 0, 0, 0, 0]]).1,
      Err(1002)
    );
  }

  #[test]
  fn close_frames_are_parsed_and_checked() {
    let ok = |p: &[u8]| feed_all(&mut Codec::default(), &[masked(OP_CLOSE, true, p)]);
    assert_eq!(
      ok(&[]).0,
      vec![Item::Close {
        code: 1005,
        reason: vec![]
      }]
    );
    assert_eq!(
      ok(&[0x03, 0xe8, b'b', b'y', b'e']).0,
      vec![Item::Close {
        code: 1000,
        reason: b"bye".to_vec()
      }]
    );
    assert_eq!(ok(&[0x03]).1, Err(1002), "one byte is not a status");
    assert_eq!(ok(&[0x03, 0xed]).1, Err(1002), "1005 on the wire is invalid");
    assert_eq!(ok(&[0x03, 0xe8, 0xff]).1, Err(1007), "reason must be UTF-8");
  }

  #[test]
  fn nothing_is_read_after_a_close() {
    let wire = [masked(OP_CLOSE, true, &[]), masked(OP_TEXT, true, b"late")].concat();
    let mut c = Codec::default();
    let (out, _) = feed_all(&mut c, &[wire]);
    assert_eq!(out.len(), 1);
    assert_eq!(feed_all(&mut c, &[masked(OP_TEXT, true, b"later")]).0.len(), 0);
  }

  #[test]
  fn server_frames_have_the_right_header() {
    let mut f = Vec::new();
    frame_into(&mut f, OP_TEXT, b"hi");
    assert_eq!(f, [0x81, 2, b'h', b'i']);
    let mut f = Vec::new();
    frame_into(&mut f, OP_BINARY, &[0; 126]);
    assert_eq!(&f[..4], &[0x82, 126, 0, 126]);
    let mut f = Vec::new();
    frame_into(&mut f, OP_BINARY, &vec![0; 70_000]);
    assert_eq!(&f[..10], &[0x82, 127, 0, 0, 0, 0, 0, 1, 17, 112]);
  }

  #[test]
  fn handshake_needs_get_upgrade_version_and_key() {
    let good = |name: &str| match name {
      "upgrade" => Some("WebSocket".to_owned()),
      "sec-websocket-key" => Some("dGhlIHNhbXBsZSBub25jZQ==".to_owned()),
      "sec-websocket-version" => Some("13".to_owned()),
      "sec-websocket-protocol" => Some("chat, superchat".to_owned()),
      _ => None,
    };
    let res = String::from_utf8(handshake(true, good).unwrap()).unwrap();
    assert!(res.starts_with("HTTP/1.1 101 Switching Protocols\r\n"));
    assert!(res.contains("Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n"));
    assert!(res.contains("Sec-WebSocket-Protocol: chat\r\n"));
    assert!(res.ends_with("\r\n\r\n"));
    assert!(handshake(false, good).is_none());
    assert!(handshake(true, |n| if n == "sec-websocket-version" {
      Some("8".into())
    } else {
      good(n)
    })
    .is_none());
    assert!(handshake(true, |n| if n == "sec-websocket-key" { None } else { good(n) }).is_none());
    assert!(handshake(true, |n| if n == "sec-websocket-key" {
      Some("!!!!!!!!!!!!!!!!!!!!!!==".into())
    } else {
      good(n)
    })
    .is_none());
    assert!(handshake(true, |n| if n == "upgrade" { Some("h2c".into()) } else { good(n) }).is_none());
  }
}
