//! `express.multipart({ dest })` (RX-19): the request body is parsed in Rust and each file part is written to
//! disk as it arrives, so JS never sees the bytes and memory stays flat for any upload size. JS gets the text
//! fields and the facts about each stored file, in `multer`'s shape. With `onFile`, a file part goes to JS
//! chunk by chunk instead, and Rust waits for JS to take each chunk (backpressure). The parse runs on the Tokio pool, on both
//! lanes. The body is read one frame at a time (`Upload::start_native`), so TCP flow control paces the client.
use std::{
  fmt, io,
  path::{Path, PathBuf},
  pin::Pin,
  sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
  },
  task::Poll,
};

use futures_util::{Stream, StreamExt};
use hyper::body::Bytes;
use napi::{
  bindgen_prelude::{Buffer, Promise},
  threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode},
};
use napi_derive::napi;
use tokio::io::{AsyncWriteExt, BufWriter};

use crate::{request::Request, upload::Upload};

const WRITE_BUFFER: usize = 256 * 1024;

#[napi(object)]
pub struct MultipartSpec {
  /// Directory for the files. JS has created it.
  pub dest: String,
  /// Random hex that starts every stored file name; Rust appends a counter.
  pub prefix: String,
  pub content_type: String,
  pub limits: Limits,
}

/// busboy's option names, resolved by JS (defaults, `Infinity`). Counts and sizes of 2^53 or more mean no limit.
#[napi(object)]
#[derive(Clone, Copy)]
pub struct Limits {
  pub field_name_size: f64,
  pub field_size: f64,
  /// Bytes of all text fields together.
  pub fields_size: f64,
  pub fields: f64,
  pub file_size: f64,
  pub files: f64,
  pub parts: f64,
  /// Bytes that may arrive while Rust waits for the end of the part headers (and before the first boundary).
  pub header_size: f64,
  pub body_size: f64,
}

#[napi(object)]
#[derive(Default)]
pub struct Field {
  pub name: String,
  pub value: String,
}

#[napi(object)]
pub struct StoredFile {
  pub info: FileInfo,
  /// The name on disk; set also with `onFile`, where JS drops it.
  pub filename: String,
  pub size: i64,
}

#[napi(object)]
#[derive(Default)]
pub struct Parsed {
  pub fields: Vec<Field>,
  pub files: Vec<StoredFile>,
}

/// One step of a file part sent to `onFile`: `start` (with `info`), `data` (with `chunk`), then `end`.
#[napi(object)]
pub struct FileEvent {
  pub kind: String,
  pub info: Option<FileInfo>,
  pub chunk: Option<Buffer>,
}

#[napi(object)]
#[derive(Clone)]
pub struct FileInfo {
  pub fieldname: String,
  pub originalname: String,
  pub encoding: String,
  pub mimetype: String,
}

type Done = ThreadsafeFunction<Parsed, (), Parsed, napi::Status, true>;
/// The JS handler returns a promise that settles when it has taken the chunk.
type Events = ThreadsafeFunction<FileEvent, Promise<()>, FileEvent, napi::Status, true>;

#[napi]
impl Request {
  /// Parses the multipart body into `spec.dest` (or into `events`, when given), then calls
  /// `done(err, { fields, files })`. An error starting with `multipart:` is the client's malformed body;
  /// the files already written are removed.
  #[napi(
    catch_unwind,
    ts_args_type = "spec: MultipartSpec, done: (err: Error | null, out: Parsed) => void, events?: (err: Error | null, event: FileEvent) => Promise<void>"
  )]
  pub fn parse_multipart(&mut self, spec: MultipartSpec, done: Done, events: Option<Events>) {
    let (first, upload) = self.take_body_source();
    crate::server::runtime().spawn(async move {
      let out = parse(&spec, events, first, upload)
        .await
        .map_err(napi::Error::from_reason);
      done.call(out, ThreadsafeFunctionCallMode::NonBlocking);
    });
  }
}

fn io_err(e: &io::Error) -> String {
  format!("io: {e}")
}

fn bad(e: &impl std::fmt::Display) -> String {
  format!("multipart: {e}")
}

/// A parser error as the reason JS reads: a limit hit by the body stream keeps its code, the rest is malformed input.
fn fail(e: &multer::Error) -> String {
  match e {
    multer::Error::StreamReadFailed(src) => src.downcast_ref::<Limit>().map_or_else(|| bad(e), |l| l.0.clone()),
    _ => bad(e),
  }
}

/// A limit was hit. Its text is what JS turns into a `MulterError` (`limit LIMIT_X field`).
#[derive(Debug)]
struct Limit(String);

impl fmt::Display for Limit {
  fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
    f.write_str(&self.0)
  }
}

impl std::error::Error for Limit {}

fn limit(code: &str, field: Option<&str>) -> String {
  format!("limit {code} {}", field.unwrap_or_default())
}

type BoxError = Box<dyn std::error::Error + Send + Sync>;

/// The bytes Rust already read, then the frames of the upload.
fn body_stream(first: Option<Bytes>, upload: Option<Upload>) -> impl Stream<Item = io::Result<Bytes>> + Send {
  let started = upload.and_then(|mut u| u.start_native().map(|(rx, pull)| (u, rx, pull)));
  let frames = futures_util::stream::unfold(started, |state| async move {
    let (upload, mut rx, pull) = state?;
    match rx.recv().await {
      Some(Ok(Some(frame))) => {
        pull.add_permits(1);
        Some((Ok(frame), Some((upload, rx, pull))))
      }
      Some(Err(e)) => Some((Err(io::Error::other(e)), None)),
      Some(Ok(None)) | None => None,
    }
  });
  futures_util::stream::iter(first.into_iter().map(Ok)).chain(frames)
}

/// What the parser may still read before it must have found the end of the part headers. `read_parts` sets it
/// before each `next_field`; `u64::MAX` while a part body streams.
type HeadBudget = Arc<AtomicU64>;

/// Hands `body` to the parser one frame per poll and enforces the limits that no part field can see: the whole
/// body, and the bytes that arrive while multer buffers a preamble or part headers (it keeps those in memory until
/// it finds the end). A frame is judged by the bytes fed before it, so a header block of `header_size` always fits.
fn limited(
  body: impl Stream<Item = io::Result<Bytes>> + Send,
  body_size: u64,
  budget: HeadBudget,
) -> impl Stream<Item = Result<Bytes, BoxError>> + Send {
  let mut body = Box::pin(body);
  let (mut total, mut yielded) = (0u64, false);
  futures_util::stream::poll_fn(move |cx| {
    if std::mem::take(&mut yielded) {
      // Let the parser look at this frame before it gets the next one.
      cx.waker().wake_by_ref();
      return Poll::Pending;
    }
    let item = Pin::new(&mut body).poll_next(cx);
    let Poll::Ready(Some(Ok(frame))) = &item else {
      return item.map(|i| i.map(|r| r.map_err(BoxError::from)));
    };
    yielded = true;
    total += frame.len() as u64;
    let left = budget.load(Ordering::Relaxed);
    let hit = if total > body_size {
      Some("LIMIT_BODY_SIZE")
    } else if left == 0 {
      Some("LIMIT_HEADER_SIZE")
    } else {
      None
    };
    if let Some(code) = hit {
      return Poll::Ready(Some(Err(Box::new(Limit(limit(code, None))))));
    }
    if left != u64::MAX {
      budget.store(left.saturating_sub(frame.len() as u64), Ordering::Relaxed);
    }
    item.map(|i| i.map(|r| r.map_err(BoxError::from)))
  })
}

/// `Limits` as integers: a count or size that does not fit is "no limit".
#[derive(Clone, Copy)]
struct Caps {
  field_name_size: u64,
  field_size: u64,
  fields_size: u64,
  fields: u64,
  file_size: u64,
  files: u64,
  parts: u64,
  header_size: u64,
}

impl From<&Limits> for Caps {
  fn from(l: &Limits) -> Self {
    // `as` saturates: Infinity and anything above u64::MAX become u64::MAX, a negative or NaN becomes 0.
    Self {
      field_name_size: l.field_name_size as u64,
      field_size: l.field_size as u64,
      fields_size: l.fields_size as u64,
      fields: l.fields as u64,
      file_size: l.file_size as u64,
      files: l.files as u64,
      parts: l.parts as u64,
      header_size: l.header_size as u64,
    }
  }
}

/// One parse: the limits, the counts so far, and what has been written (so a failure can remove it).
struct Ctx<'a> {
  spec: &'a MultipartSpec,
  caps: Caps,
  events: Option<&'a Events>,
  budget: HeadBudget,
  out: Parsed,
  made: Vec<PathBuf>,
  seen: [u64; 3], // parts, fields, files
  text: u64,
}

async fn parse(
  spec: &MultipartSpec,
  events: Option<Events>,
  first: Option<Bytes>,
  upload: Option<Upload>,
) -> Result<Parsed, String> {
  let boundary = multer::parse_boundary(&spec.content_type).map_err(|e| bad(&e))?;
  let caps = Caps::from(&spec.limits);
  let budget = Arc::new(AtomicU64::new(caps.header_size));
  let body = limited(body_stream(first, upload), spec.limits.body_size as u64, budget.clone());
  let mut parts = multer::Multipart::new(body, boundary);
  let mut ctx = Ctx {
    spec,
    caps,
    events: events.as_ref(),
    budget,
    out: Parsed::default(),
    made: Vec::new(),
    seen: [0; 3],
    text: 0,
  };
  let result = ctx.read_parts(&mut parts).await;
  if result.is_err() {
    for path in ctx.made {
      let _ = tokio::fs::remove_file(path).await;
    }
  }
  result.map(|()| ctx.out)
}

impl Ctx<'_> {
  async fn read_parts(&mut self, parts: &mut multer::Multipart<'_>) -> Result<(), String> {
    loop {
      self.budget.store(self.caps.header_size, Ordering::Relaxed);
      let next = parts.next_field().await.map_err(|e| fail(&e))?;
      self.budget.store(u64::MAX, Ordering::Relaxed);
      let Some(mut field) = next else { return Ok(()) };
      self.take_part(&mut field).await?;
    }
  }

  /// Counts the part against the limits; the error carries the multer code.
  fn admit(&mut self, name: &str, is_file: bool) -> Result<(), String> {
    let (caps, seen) = (self.caps, &mut self.seen);
    seen[0] += 1;
    seen[if is_file { 2 } else { 1 }] += 1;
    if name.len() as u64 > caps.field_name_size {
      return Err(limit("LIMIT_FIELD_KEY", None));
    }
    if seen[0] > caps.parts {
      return Err(limit("LIMIT_PART_COUNT", None));
    }
    match is_file {
      true if seen[2] > caps.files => Err(limit("LIMIT_FILE_COUNT", None)),
      false if seen[1] > caps.fields => Err(limit("LIMIT_FIELD_COUNT", None)),
      _ => Ok(()),
    }
  }

  async fn take_part(&mut self, field: &mut multer::Field<'_>) -> Result<(), String> {
    let name = field.name().unwrap_or_default().to_owned();
    let original = field.file_name().map(str::to_owned);
    self.admit(&name, original.is_some())?;
    match original {
      // A file input left empty: browsers send a part with no file name. multer skips it.
      Some(original) if original.is_empty() => {
        let mut size = 0;
        while let Some(chunk) = field.chunk().await.map_err(|e| fail(&e))? {
          grow(&mut size, &chunk, self.caps.file_size, &name)?;
        }
      }
      Some(original) => {
        let filename = format!("{}{:08x}", self.spec.prefix, self.out.files.len());
        let info = file_info(field, name, &original);
        let size = match self.events {
          Some(events) => stream_file(field, events, info.clone(), self.caps.file_size).await?,
          None => {
            let path = Path::new(&self.spec.dest).join(&filename);
            self.made.push(path.clone());
            write_file(field, &path, &info.fieldname, self.caps.file_size).await?
          }
        };
        self.out.files.push(StoredFile { info, filename, size });
      }
      None => {
        let value = read_text(field, &name, self.caps.field_size).await?;
        self.text += value.len() as u64;
        if self.text > self.caps.fields_size {
          return Err(limit("LIMIT_FIELDS_SIZE", None));
        }
        self.out.fields.push(Field { value, name });
      }
    }
    Ok(())
  }
}

/// Adds `chunk` to a part's `size`; over `max` is `LIMIT_FILE_SIZE` for `name`.
fn grow(size: &mut u64, chunk: &Bytes, max: u64, name: &str) -> Result<(), String> {
  *size += chunk.len() as u64;
  if *size > max {
    return Err(limit("LIMIT_FILE_SIZE", Some(name)));
  }
  Ok(())
}

fn file_info(field: &multer::Field<'_>, fieldname: String, original: &str) -> FileInfo {
  let header = |name: &str| field.headers().get(name).and_then(|v| v.to_str().ok());
  FileInfo {
    fieldname,
    // Like busboy without `preservePath`: the part of the name after the last slash.
    originalname: original.rsplit(['/', '\\']).next().unwrap_or(original).to_owned(),
    encoding: header("content-transfer-encoding").unwrap_or("7bit").to_owned(),
    mimetype: field
      .content_type()
      .map_or("text/plain", |m| m.essence_str())
      .to_owned(),
  }
}

/// Hands a file part to `onFile` and waits for each step to settle: JS takes a chunk before Rust reads the next.
async fn stream_file(field: &mut multer::Field<'_>, events: &Events, info: FileInfo, max: u64) -> Result<i64, String> {
  let name = info.fieldname.clone();
  let step = |kind: &str, info, chunk| FileEvent {
    kind: kind.to_owned(),
    info,
    chunk,
  };
  send(events, step("start", Some(info), None)).await?;
  let mut size = 0;
  while let Some(chunk) = field.chunk().await.map_err(|e| fail(&e))? {
    grow(&mut size, &chunk, max, &name)?;
    send(events, step("data", None, Some(Buffer::from(chunk.to_vec())))).await?;
  }
  send(events, step("end", None, None)).await?;
  Ok(i64::try_from(size).unwrap_or(i64::MAX))
}

async fn send(events: &Events, event: FileEvent) -> Result<(), String> {
  let settled = events.call_async(Ok(event)).await.map_err(|e| format!("onFile: {e}"))?;
  settled.await.map_err(|e| format!("onFile: {e}"))
}

async fn write_file(field: &mut multer::Field<'_>, path: &Path, name: &str, max: u64) -> Result<i64, String> {
  let file = tokio::fs::File::create(path).await.map_err(|e| io_err(&e))?;
  let mut writer = BufWriter::with_capacity(WRITE_BUFFER, file);
  let mut size = 0;
  while let Some(chunk) = field.chunk().await.map_err(|e| fail(&e))? {
    grow(&mut size, &chunk, max, name)?;
    writer.write_all(&chunk).await.map_err(|e| io_err(&e))?;
  }
  writer.flush().await.map_err(|e| io_err(&e))?;
  Ok(i64::try_from(size).unwrap_or(i64::MAX))
}

async fn read_text(field: &mut multer::Field<'_>, name: &str, max: u64) -> Result<String, String> {
  let mut text = Vec::new();
  while let Some(chunk) = field.chunk().await.map_err(|e| fail(&e))? {
    if (text.len() + chunk.len()) as u64 > max {
      return Err(limit("LIMIT_FIELD_VALUE", Some(name)));
    }
    text.extend_from_slice(&chunk);
  }
  Ok(String::from_utf8_lossy(&text).into_owned())
}
