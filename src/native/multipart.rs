//! `express.multipart({ dest })` (RX-19): the request body is parsed in Rust and each file part is written to
//! disk as it arrives, so JS never sees the bytes and memory stays flat for any upload size. JS gets the text
//! fields and the facts about each stored file, in `multer`'s shape. With `onFile`, a file part goes to JS
//! chunk by chunk instead, and Rust waits for JS to take each chunk (backpressure). The parse runs on the Tokio pool, on both
//! lanes. The body is read one frame at a time (`Upload::start_native`), so TCP flow control paces the client.
use std::{
  io,
  path::{Path, PathBuf},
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

/// A text field longer than this fails the request, as busboy's default `fieldSize` does for multer.
const FIELD_LIMIT: usize = 1024 * 1024;
const WRITE_BUFFER: usize = 256 * 1024;

#[napi(object)]
pub struct MultipartSpec {
  /// Directory for the files. JS has created it.
  pub dest: String,
  /// Random hex that starts every stored file name; Rust appends a counter.
  pub prefix: String,
  pub content_type: String,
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

async fn parse(
  spec: &MultipartSpec,
  events: Option<Events>,
  first: Option<Bytes>,
  upload: Option<Upload>,
) -> Result<Parsed, String> {
  let boundary = multer::parse_boundary(&spec.content_type).map_err(|e| bad(&e))?;
  let mut parts = multer::Multipart::new(body_stream(first, upload), boundary);
  let (mut out, mut made) = (Parsed::default(), Vec::new());
  let result = read_parts(&mut parts, spec, events.as_ref(), &mut out, &mut made).await;
  if result.is_err() {
    for path in made {
      let _ = tokio::fs::remove_file(path).await;
    }
  }
  result.map(|()| out)
}

async fn read_parts(
  parts: &mut multer::Multipart<'_>,
  spec: &MultipartSpec,
  events: Option<&Events>,
  out: &mut Parsed,
  made: &mut Vec<PathBuf>,
) -> Result<(), String> {
  while let Some(mut field) = parts.next_field().await.map_err(|e| bad(&e))? {
    let name = field.name().unwrap_or_default().to_owned();
    match field.file_name().map(str::to_owned) {
      // A file input left empty: browsers send a part with no file name. multer skips it.
      Some(original) if original.is_empty() => while field.chunk().await.map_err(|e| bad(&e))?.is_some() {},
      Some(original) => {
        let filename = format!("{}{:08x}", spec.prefix, out.files.len());
        let info = file_info(&field, name, &original);
        let size = match events {
          Some(events) => stream_file(&mut field, events, info.clone()).await?,
          None => {
            let path = Path::new(&spec.dest).join(&filename);
            made.push(path.clone());
            write_file(&mut field, &path).await?
          }
        };
        out.files.push(StoredFile { info, filename, size });
      }
      None => out.fields.push(Field {
        value: read_text(&mut field).await?,
        name,
      }),
    }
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
async fn stream_file(field: &mut multer::Field<'_>, events: &Events, info: FileInfo) -> Result<i64, String> {
  let step = |kind: &str, info, chunk| FileEvent {
    kind: kind.to_owned(),
    info,
    chunk,
  };
  send(events, step("start", Some(info), None)).await?;
  let mut size = 0i64;
  while let Some(chunk) = field.chunk().await.map_err(|e| bad(&e))? {
    size += i64::try_from(chunk.len()).unwrap_or(i64::MAX);
    send(events, step("data", None, Some(Buffer::from(chunk.to_vec())))).await?;
  }
  send(events, step("end", None, None)).await?;
  Ok(size)
}

async fn send(events: &Events, event: FileEvent) -> Result<(), String> {
  let settled = events.call_async(Ok(event)).await.map_err(|e| format!("onFile: {e}"))?;
  settled.await.map_err(|e| format!("onFile: {e}"))
}

async fn write_file(field: &mut multer::Field<'_>, path: &Path) -> Result<i64, String> {
  let file = tokio::fs::File::create(path).await.map_err(|e| io_err(&e))?;
  let mut writer = BufWriter::with_capacity(WRITE_BUFFER, file);
  let mut size = 0i64;
  while let Some(chunk) = field.chunk().await.map_err(|e| bad(&e))? {
    writer.write_all(&chunk).await.map_err(|e| io_err(&e))?;
    size += i64::try_from(chunk.len()).unwrap_or(i64::MAX);
  }
  writer.flush().await.map_err(|e| io_err(&e))?;
  Ok(size)
}

async fn read_text(field: &mut multer::Field<'_>) -> Result<String, String> {
  let mut text = Vec::new();
  while let Some(chunk) = field.chunk().await.map_err(|e| bad(&e))? {
    if text.len() + chunk.len() > FIELD_LIMIT {
      return Err(bad(&"field value too long"));
    }
    text.extend_from_slice(&chunk);
  }
  Ok(String::from_utf8_lossy(&text).into_owned())
}
