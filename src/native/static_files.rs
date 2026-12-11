//! `express.static` fast path. Serves plain file hits like `send` does, with a bounded
//! cache of raw + compressed bytes keyed by `(path, mtime, size, encoding)` validated by
//! stat metadata on every request. Any case it is not sure about (ranges, directories,
//! dotfiles, `..`, odd encodings, big files, If-Match) passes to JS `serve-static`.
use std::{
  borrow::Cow,
  collections::HashMap,
  io::Read,
  path::{Path, PathBuf},
  sync::{Arc, RwLock},
  time::{SystemTime, UNIX_EPOCH},
};

use http_body_util::Full;
use hyper::{
  body::Bytes,
  header::{self, HeaderMap, HeaderValue},
  http::request::Parts,
  Method, Response, StatusCode,
};
use napi_derive::napi;

use crate::native::{
  compress::{self, Compressor, Encoding},
  cors::{self, CorsSpec},
};

const MAX_CACHE_ENTRIES: usize = 1024;
const MAX_CACHE_BYTES: usize = 32 * 1024 * 1024;
const MAX_CACHED_FILE_BYTES: usize = 1024 * 1024;

#[napi(object)]
#[derive(Clone)]
pub struct StaticSpec {
  /// Mount path without a trailing slash; "" for the root.
  pub mount: String,
  /// Absolute root directory.
  pub root: String,
  /// Full Cache-Control value, or None when cacheControl is off.
  pub cache_control: Option<String>,
  pub etag: bool,
  pub last_modified: bool,
  pub case_sensitive: bool,
  /// Larger files pass to JS, which streams them.
  pub max_bytes: u32,
}

pub struct StaticStage {
  pub spec: StaticSpec,
  pub cache_control: Option<HeaderValue>,
  cache: RwLock<FileCache>,
}

impl StaticStage {
  pub fn new(spec: StaticSpec) -> Self {
    let cache_control = spec
      .cache_control
      .as_deref()
      .and_then(|s| HeaderValue::from_str(s).ok());
    Self {
      spec,
      cache_control,
      cache: RwLock::new(FileCache::default()),
    }
  }
}

#[derive(Default)]
struct FileCache {
  entries: HashMap<String, Arc<CachedFile>>,
  total_bytes: usize,
}

impl FileCache {
  fn insert(&mut self, key: String, file: Arc<CachedFile>) {
    if file.raw.len() > MAX_CACHED_FILE_BYTES {
      return;
    }
    if let Some(prev) = self.entries.remove(&key) {
      self.total_bytes = self.total_bytes.saturating_sub(prev.raw.len());
    }
    if self.entries.len() >= MAX_CACHE_ENTRIES || self.total_bytes + file.raw.len() > MAX_CACHE_BYTES {
      self.entries.clear();
      self.total_bytes = 0;
    }
    self.total_bytes += file.raw.len();
    self.entries.insert(key, file);
  }

  fn remove(&mut self, key: &str) {
    if let Some(prev) = self.entries.remove(key) {
      self.total_bytes = self.total_bytes.saturating_sub(prev.raw.len());
    }
  }
}

struct CachedFile {
  full: PathBuf,
  mtime: SystemTime,
  mtime_secs: u64,
  size: u64,
  last_modified: HeaderValue,
  etag_str: String,
  etag: HeaderValue,
  content_type: HeaderValue,
  raw: Bytes,
  raw_len: HeaderValue,
  encoded: RwLock<[Option<Bytes>; 3]>,
}

impl CachedFile {
  fn new(full: PathBuf, mtime: SystemTime, bytes: Bytes, content_type: HeaderValue) -> Option<Self> {
    let dur = mtime.duration_since(UNIX_EPOCH).unwrap_or_default();
    // Node's stat Date is `Math.round(sec * 1e3 + nsec / 1e6)` in doubles, and `send` builds ETag and Last-Modified
    // from it. The same double math gives the same millisecond, also within 122 ns of a half-millisecond boundary.
    let mtime_ms = (dur.as_secs() as f64 * 1e3 + f64::from(dur.subsec_nanos()) / 1e6).round() as u64;
    let mtime_secs = mtime_ms / 1000;
    let size = bytes.len() as u64;
    let lm_str = httpdate::fmt_http_date(UNIX_EPOCH + std::time::Duration::from_secs(mtime_secs));
    let etag_str = format!("W/\"{:x}-{:x}\"", size, mtime_ms);
    let last_modified = HeaderValue::from_str(&lm_str).ok()?;
    let etag = HeaderValue::from_str(&etag_str).ok()?;
    Some(Self {
      full,
      mtime,
      mtime_secs,
      size,
      last_modified,
      etag_str,
      etag,
      content_type,
      raw_len: HeaderValue::from(size),
      raw: bytes,
      encoded: RwLock::new([None, None, None]),
    })
  }

  async fn get_or_encode(&self, enc: Encoding) -> Option<Bytes> {
    let idx = match enc {
      Encoding::Br => 0,
      Encoding::Gzip => 1,
      Encoding::Deflate => 2,
      Encoding::Identity => return Some(self.raw.clone()),
    };
    if let Some(hit) = self.encoded.read().ok().and_then(|g| g[idx].clone()) {
      return Some(hit);
    }
    let out = if self.raw.len() > 256 * 1024 {
      let raw = self.raw.clone();
      tokio::task::spawn_blocking(move || compress::encode(enc, &raw))
        .await
        .ok()?
    } else {
      compress::encode(enc, &self.raw)
    };
    if let Ok(mut w) = self.encoded.write() {
      w[idx] = Some(out.clone());
    }
    Some(out)
  }
}

pub enum Outcome {
  Served(Response<Full<Bytes>>),
  /// Not a file here: the JS layer may skip its own lookup.
  Miss,
  /// Not handled natively: the JS layer runs as usual.
  Pass,
}

enum CacheProbe {
  Hit(Arc<CachedFile>),
  Reload(Option<PathBuf>),
  Miss,
  Pass,
}

enum DiskLoad {
  Miss,
  Pass,
  Loaded { mtime: Option<SystemTime>, bytes: Bytes },
}

pub async fn serve(
  stage: &StaticStage,
  parts: &Parts,
  mime: &HashMap<String, HeaderValue>,
  powered_by: bool,
  cors_seen: Option<&CorsSpec>,
  gzip: Option<&Compressor>,
) -> Outcome {
  let spec = &stage.spec;
  if parts.method != Method::GET && parts.method != Method::HEAD {
    return Outcome::Miss; // serve-static falls through on other methods
  }
  let h = &parts.headers;
  if h.contains_key(header::RANGE) || h.contains_key(header::IF_MATCH) || h.contains_key(header::IF_UNMODIFIED_SINCE) {
    return Outcome::Pass;
  }
  let Some(rest) = strip_mount(parts.uri.path(), &spec.mount, spec.case_sensitive) else {
    return Outcome::Pass; // not under this mount: JS layer never matches either
  };
  let Some(rel_str) = validate_relative(rest) else {
    return Outcome::Pass;
  };
  let entry = match probe_cache(stage, &rel_str) {
    CacheProbe::Hit(entry) => entry,
    CacheProbe::Miss => return Outcome::Miss,
    CacheProbe::Pass => return Outcome::Pass,
    CacheProbe::Reload(cached_full) => {
      let full = cached_full.unwrap_or_else(|| resolve_path(&spec.root, &rel_str));
      match load_and_cache(stage, rel_str.as_ref(), full, mime).await {
        Ok(Some(entry)) => entry,
        Ok(None) => return Outcome::Pass,
        Err(is_miss) => return if is_miss { Outcome::Miss } else { Outcome::Pass },
      }
    }
  };
  serve_entry(stage, &entry, parts, powered_by, cors_seen, gzip).await
}

fn resolve_path(root: &str, rel_str: &str) -> PathBuf {
  let mut full = PathBuf::from(root);
  for seg in rel_str.trim_start_matches('/').split('/') {
    full.push(seg);
  }
  full
}

fn probe_cache(stage: &StaticStage, key: &str) -> CacheProbe {
  let cached = stage.cache.read().ok().and_then(|g| g.entries.get(key).cloned());
  let Some(entry) = cached else {
    return CacheProbe::Reload(None);
  };
  match std::fs::metadata(&entry.full) {
    Ok(meta) => {
      if !meta.is_file() || meta.len() > stage.spec.max_bytes as u64 {
        if let Ok(mut w) = stage.cache.write() {
          w.remove(key);
        }
        return CacheProbe::Pass;
      }
      if meta.len() == entry.size && meta.modified().ok() == Some(entry.mtime) {
        return CacheProbe::Hit(entry);
      }
      CacheProbe::Reload(Some(entry.full.clone()))
    }
    Err(e) if e.kind() == std::io::ErrorKind::NotFound || e.kind() == std::io::ErrorKind::NotADirectory => {
      if let Ok(mut w) = stage.cache.write() {
        w.remove(key);
      }
      CacheProbe::Miss
    }
    Err(_) => CacheProbe::Pass,
  }
}

async fn load_and_cache(
  stage: &StaticStage,
  key: &str,
  full: PathBuf,
  mime: &HashMap<String, HeaderValue>,
) -> Result<Option<Arc<CachedFile>>, bool> {
  let max_bytes = stage.spec.max_bytes as u64;
  let io_path = full.clone();
  let disk = tokio::task::spawn_blocking(move || read_disk(&io_path, max_bytes))
    .await
    .map_err(|_| false)?;
  let (mtime, bytes) = match disk {
    DiskLoad::Miss => {
      if let Ok(mut w) = stage.cache.write() {
        w.remove(key);
      }
      return Err(true);
    }
    DiskLoad::Pass => return Err(false),
    DiskLoad::Loaded { mtime, bytes } => (mtime, bytes),
  };
  let Some(mtime) = mtime else {
    return Ok(None);
  };
  let ctype = content_type_for(&full, mime);
  let Some(entry) = CachedFile::new(full, mtime, bytes, ctype).map(Arc::new) else {
    return Err(false);
  };
  if let Ok(mut w) = stage.cache.write() {
    w.insert(key.to_owned(), entry.clone());
  }
  Ok(Some(entry))
}

fn read_disk(full: &Path, max_bytes: u64) -> DiskLoad {
  let mut file = match std::fs::File::open(full) {
    Ok(f) => f,
    Err(e) if e.kind() == std::io::ErrorKind::NotFound || e.kind() == std::io::ErrorKind::NotADirectory => {
      return DiskLoad::Miss
    }
    Err(_) => return DiskLoad::Pass,
  };
  let Ok(meta) = file.metadata() else {
    return DiskLoad::Pass;
  };
  if !meta.is_file() || meta.len() > max_bytes {
    return DiskLoad::Pass;
  }
  let mut buf = Vec::with_capacity(meta.len() as usize);
  if file.read_to_end(&mut buf).is_err() || buf.len() as u64 > max_bytes {
    return DiskLoad::Pass;
  }
  DiskLoad::Loaded {
    mtime: meta.modified().ok(),
    bytes: Bytes::from(buf),
  }
}

async fn serve_entry(
  stage: &StaticStage,
  entry: &CachedFile,
  parts: &Parts,
  powered_by: bool,
  cors_seen: Option<&CorsSpec>,
  gzip: Option<&Compressor>,
) -> Outcome {
  let spec = &stage.spec;
  let mut headers = HeaderMap::with_capacity(9);
  if powered_by {
    headers.insert("x-powered-by", HeaderValue::from_static("Express"));
  }
  headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
  if let Some(cc) = &stage.cache_control {
    headers.insert(header::CACHE_CONTROL, cc.clone());
  }
  if spec.last_modified {
    headers.insert(header::LAST_MODIFIED, entry.last_modified.clone());
  }
  if spec.etag {
    headers.insert(header::ETAG, entry.etag.clone());
  }
  if is_fresh(
    &parts.headers,
    spec.etag.then_some(entry.etag_str.as_str()),
    spec.last_modified.then_some(entry.mtime_secs),
  ) {
    if let Some(c) = cors_seen {
      cors::add_simple(c, &mut headers);
    }
    return Outcome::Served(respond(StatusCode::NOT_MODIFIED, headers, Bytes::new()));
  }

  headers.insert(header::CONTENT_TYPE, entry.content_type.clone());
  headers.insert(header::CONTENT_LENGTH, entry.raw_len.clone());
  if let Some(c) = cors_seen {
    cors::add_simple(c, &mut headers);
  }
  let body = match gzip {
    Some(c) => {
      let choice = Compressor::choose(parts);
      match c.decide(&mut headers, &choice, entry.raw.len() as f64) {
        Some(enc) if !entry.raw.is_empty() => {
          let Some(out) = entry.get_or_encode(enc).await else {
            return Outcome::Served(respond(
              StatusCode::INTERNAL_SERVER_ERROR,
              HeaderMap::new(),
              Bytes::new(),
            ));
          };
          compress::mark(&mut headers, enc);
          out
        }
        _ if parts.method == Method::HEAD => Bytes::new(),
        _ => entry.raw.clone(),
      }
    }
    None if parts.method == Method::HEAD => Bytes::new(),
    None => entry.raw.clone(),
  };
  Outcome::Served(respond(StatusCode::OK, headers, body))
}

fn content_type_for(full: &Path, mime: &HashMap<String, HeaderValue>) -> HeaderValue {
  let ext = full
    .extension()
    .and_then(|e| e.to_str())
    .map(str::to_ascii_lowercase)
    .unwrap_or_default();
  mime
    .get(&ext)
    .cloned()
    .unwrap_or_else(|| HeaderValue::from_static("application/octet-stream"))
}

fn respond(status: StatusCode, headers: HeaderMap, body: Bytes) -> Response<Full<Bytes>> {
  let mut res = Response::new(Full::new(body));
  *res.status_mut() = status;
  *res.headers_mut() = headers;
  res
}

/// Path after the mount, as the router would strip it ("" becomes "/").
pub(crate) fn strip_mount<'a>(path: &'a str, mount: &str, case_sensitive: bool) -> Option<&'a str> {
  if mount.is_empty() {
    return Some(path);
  }
  let head = path.get(..mount.len())?;
  let same = if case_sensitive {
    head == mount
  } else {
    head.eq_ignore_ascii_case(mount)
  };
  if !same {
    return None;
  }
  match &path[mount.len()..] {
    "" => Some("/"),
    rest if rest.starts_with('/') => Some(rest),
    _ => None,
  }
}

/// Percent-decodes and rejects anything that is not a plain path of normal names.
/// `..`, dot-names, backslashes, NUL, empty segments and directories (trailing slash)
/// all return None, so the JS layer applies send's exact rules (403, 404, redirect).
fn validate_relative(path: &str) -> Option<Cow<'_, str>> {
  let decoded = percent_decode(path)?;
  let rel = decoded.strip_prefix('/')?;
  if rel.is_empty() || rel.ends_with('/') || rel.contains(['\\', '\0']) {
    return None;
  }
  for seg in rel.split('/') {
    if seg.is_empty() || seg.starts_with('.') || (cfg!(windows) && seg.contains(':')) {
      return None;
    }
  }
  Some(decoded)
}

#[cfg(test)]
fn safe_relative(path: &str) -> Option<PathBuf> {
  validate_relative(path).map(|d| resolve_path("", &d))
}

fn percent_decode(s: &str) -> Option<Cow<'_, str>> {
  let bytes = s.as_bytes();
  if !bytes.contains(&b'%') {
    return Some(Cow::Borrowed(s));
  }
  let mut out = Vec::with_capacity(bytes.len());
  let mut i = 0;
  while i < bytes.len() {
    if bytes[i] == b'%' {
      let hex = std::str::from_utf8(bytes.get(i + 1..i + 3)?).ok()?;
      out.push(u8::from_str_radix(hex, 16).ok()?);
      i += 3;
    } else {
      out.push(bytes[i]);
      i += 1;
    }
  }
  String::from_utf8(out).ok().map(Cow::Owned)
}

/// `fresh` (npm) semantics for If-None-Match and If-Modified-Since.
fn is_fresh(h: &HeaderMap, etag: Option<&str>, mtime_secs: Option<u64>) -> bool {
  let none_match = h.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok());
  let modified_since = h.get(header::IF_MODIFIED_SINCE).and_then(|v| v.to_str().ok());
  if none_match.is_none() && modified_since.is_none() {
    return false;
  }
  if let Some(cc) = h.get(header::CACHE_CONTROL).and_then(|v| v.to_str().ok()) {
    if cc.split(',').any(|d| d.trim().eq_ignore_ascii_case("no-cache")) {
      return false;
    }
  }
  if let Some(nm) = none_match.filter(|nm| *nm != "*") {
    let Some(etag) = etag else { return false };
    let strip = |t: &str| t.trim().trim_start_matches("W/").to_owned();
    if !nm.split(',').any(|t| strip(t) == strip(etag)) {
      return false;
    }
  }
  if let Some(ims) = modified_since {
    let (Some(mtime), Ok(since)) = (mtime_secs, httpdate::parse_http_date(ims)) else {
      return false;
    };
    let since = since.duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    if mtime > since {
      return false;
    }
  }
  true
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn rejects_traversal_and_odd_paths() {
    for p in [
      "/../a",
      "/a/../b",
      "/%2e%2e/a",
      "/..%2fa",
      "/a%5cb",
      "/a%00b",
      "/.env",
      "/dir/",
      "/",
      "/a//b",
      "/%zz",
    ] {
      assert!(safe_relative(p).is_none(), "{p}");
    }
    assert_eq!(
      safe_relative("/css/site%20x.css"),
      Some(PathBuf::from("css/site x.css"))
    );
  }

  #[test]
  fn strips_mounts_like_the_router() {
    assert_eq!(strip_mount("/assets/a.css", "/assets", false), Some("/a.css"));
    assert_eq!(strip_mount("/ASSETS/a.css", "/assets", false), Some("/a.css"));
    assert_eq!(strip_mount("/ASSETS/a.css", "/assets", true), None);
    assert_eq!(strip_mount("/assetsx/a.css", "/assets", false), None);
    assert_eq!(strip_mount("/assets", "/assets", false), Some("/"));
  }
}
