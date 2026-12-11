//! A streamed request body (RX-07, RX-08). One task per body reads ahead up to `PREFETCH` bytes,
//! as Node's socket reads ahead to its highWaterMark: a client that leaves mid-upload is seen
//! even before JS reads. Frames go to JS one per pull, so a stalled reader stops the reads and
//! TCP flow control slows the uploader.
use std::{
  collections::VecDeque,
  sync::{Arc, Mutex},
};

use http_body_util::BodyExt;
use hyper::body::{Bytes, Incoming};
use napi::{
  bindgen_prelude::{Buffer, Error},
  threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode},
};
use tokio::sync::{mpsc, oneshot, Semaphore};

use crate::{
  conn::Deadline,
  request::{AbortSlot, BODY_STREAMS},
};

pub const PREFETCH: usize = 64 * 1024;

// Weak: a parked body reader must not keep the process alive.
pub type BodySink = ThreadsafeFunction<Option<Buffer>, (), Option<Buffer>, napi::Status, true, true>;

/// `Ok(None)` ends the body; `Err` means the client left.
pub(crate) type Item = std::result::Result<Option<Bytes>, String>;

/// Where the frames go: a JS stream, or a Rust reader (RX-19 multipart parses the body without JS).
enum Sink {
  Js(BodySink),
  Rust(mpsc::UnboundedSender<Item>),
}

impl Sink {
  fn send(&self, item: Item) {
    match self {
      Self::Js(sink) => {
        let item = item
          .map(|c| c.map(|b| Buffer::from(b.to_vec())))
          .map_err(Error::from_reason);
        sink.call(item, ThreadsafeFunctionCallMode::NonBlocking);
      }
      Self::Rust(tx) => {
        let _ = tx.send(item);
      }
    }
  }
}

pub struct Upload {
  sink: Option<oneshot::Sender<Sink>>,
  pull: Arc<Semaphore>,
  /// Dropped with the upload: the task stops and lets hyper discard the rest.
  _cancel: oneshot::Sender<()>,
}

impl Upload {
  /// `prefix`: frames the lane already took off `body` (the libuv lane reads what has arrived before dispatch).
  pub fn spawn(body: Incoming, prefix: Vec<Bytes>, abort: Arc<Mutex<AbortSlot>>, deadline: Option<Deadline>) -> Self {
    let (sink_tx, sink_rx) = oneshot::channel();
    let (cancel_tx, cancel_rx) = oneshot::channel();
    let pull = Arc::new(Semaphore::new(0));
    AbortSlot::set_body_open(&abort, true);
    // Not `tokio::spawn`: the libuv lane calls this from the V8 thread, which has no runtime context.
    crate::server::runtime().spawn(run(body, prefix, abort, sink_rx, pull.clone(), cancel_rx, deadline));
    Self {
      sink: Some(sink_tx),
      pull,
      _cancel: cancel_tx,
    }
  }

  /// JS starts reading: chunks go to `sink`, the first one now.
  pub fn start(&mut self, sink: BodySink) {
    if let Some(tx) = self.sink.take() {
      BODY_STREAMS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
      let _ = tx.send(Sink::Js(sink));
      self.pull.add_permits(1);
    }
  }

  /// A Rust reader takes the frames. It calls `pull` on the returned handle after each frame it has used,
  /// so one frame is in flight at a time and TCP flow control slows the uploader.
  pub fn start_native(&mut self) -> Option<(mpsc::UnboundedReceiver<Item>, Arc<Semaphore>)> {
    let tx = self.sink.take()?;
    let (frames, rx) = mpsc::unbounded_channel();
    let _ = tx.send(Sink::Rust(frames));
    self.pull.add_permits(1);
    Some((rx, self.pull.clone()))
  }

  /// The JS stream wants the next chunk.
  pub fn pull(&self) {
    self.pull.add_permits(1);
  }
}

async fn run(
  mut body: Incoming,
  prefix: Vec<Bytes>,
  abort: Arc<Mutex<AbortSlot>>,
  mut sink_rx: oneshot::Receiver<Sink>,
  pull: Arc<Semaphore>,
  mut cancel: oneshot::Receiver<()>,
  deadline: Option<Deadline>,
) {
  let at = deadline.as_ref().map(|d| d.at);
  let mut queued = prefix.iter().map(Bytes::len).sum::<usize>();
  let mut queue = prefix.into_iter().map(|b| Ok(Some(b))).collect::<VecDeque<Item>>();
  let (mut done, mut sink) = (false, None);
  loop {
    tokio::select! {
      biased;
      _ = &mut cancel => return,
      // requestTimeout: the body is still unfinished. Dropping the connection ends `body` with
      // an error, which the next frame reports as a client gone.
      // The reader gets the error (now, or at its first read), as Node's ECONNRESET.
      _ = tokio::time::sleep_until(at.unwrap_or_else(tokio::time::Instant::now)), if !done && at.is_some() => {
        if let Some(d) = &deadline {
          d.conn.kill();
        }
        AbortSlot::fire(&abort);
        (done, queued) = (true, 0);
        queue.clear();
        queue.push_back(Err("request timeout".to_owned()));
        pull.add_permits(usize::from(sink.is_some()));
      }
      s = &mut sink_rx, if sink.is_none() => match s {
        Ok(s) => sink = Some(s),
        Err(_) => return,
      },
      p = pull.acquire(), if sink.is_some() && !queue.is_empty() => {
        let (Ok(p), Some(item), Some(sink)) = (p, queue.pop_front(), sink.as_ref()) else { return };
        p.forget();
        queued -= item.as_ref().map_or(0, |c| c.as_ref().map_or(0, Bytes::len));
        let last = !matches!(item, Ok(Some(_)));
        sink.send(item);
        if last {
          return;
        }
      }
      frame = body.frame(), if !done && queued < PREFETCH => match frame {
        None => {
          done = true;
          AbortSlot::set_body_open(&abort, false);
          queue.push_back(Ok(None));
        }
        Some(Err(e)) => {
          done = true;
          AbortSlot::set_body_open(&abort, false);
          AbortSlot::fire(&abort);
          queue.push_back(Err(e.to_string()));
        }
        // Trailers and empty frames carry no data.
        Some(Ok(frame)) => {
          if let Ok(data) = frame.into_data().map_err(drop).and_then(|d| if d.is_empty() { Err(()) } else { Ok(d) }) {
            queued += data.len();
            queue.push_back(Ok(Some(data)));
          }
        }
      },
    }
  }
}
