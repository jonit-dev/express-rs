//! `express.static` fast path. Serves plain file hits like `send` does. Any case it is
//! not sure about (ranges, directories, dotfiles, `..`, odd encodings, big files,
//! If-Match) passes to the JS `serve-static` layer, which keeps exact Express behavior.
use std::{
  collections::HashMap,
  path::{Path, PathBuf},
  time::UNIX_EPOCH,
};

use http_body_util::Full;
use hyper::{
  body::Bytes,
  header::{self, HeaderMap, HeaderValue},
  http::request::Parts,
  Method, Response, StatusCode,
};
use napi_derive::napi;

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

pub enum Outcome {
  Served(Response<Full<Bytes>>),
  /// Not a file here: the JS layer may skip its own lookup.
  Miss,
  /// Not handled natively: the JS layer runs as usual.
  Pass,
}

pub async fn serve(spec: &StaticSpec, parts: &Parts, mime: &HashMap<String, String>, powered_by: bool) -> Outcome {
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
  let Some(rel) = safe_relative(rest) else {
    return Outcome::Pass;
  };
  let full = Path::new(&spec.root).join(&rel);
  let meta = match tokio::fs::metadata(&full).await {
    Ok(m) => m,
    Err(e) if e.kind() == std::io::ErrorKind::NotFound || e.kind() == std::io::ErrorKind::NotADirectory => {
      return Outcome::Miss
    }
    Err(_) => return Outcome::Pass,
  };
  if !meta.is_file() || meta.len() > spec.max_bytes as u64 {
    return Outcome::Pass;
  }
  let mtime = meta
    .modified()
    .ok()
    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
    .unwrap_or_default();
  let mut headers = HeaderMap::new();
  if powered_by {
    headers.insert("x-powered-by", HeaderValue::from_static("Express"));
  }
  headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
  if let Some(cc) = &spec.cache_control {
    if let Ok(v) = HeaderValue::from_str(cc) {
      headers.insert(header::CACHE_CONTROL, v);
    }
  }
  let last_modified = httpdate::fmt_http_date(UNIX_EPOCH + std::time::Duration::from_secs(mtime.as_secs()));
  if spec.last_modified {
    headers.insert(header::LAST_MODIFIED, HeaderValue::from_str(&last_modified).unwrap());
  }
  let etag = format!("W/\"{:x}-{:x}\"", meta.len(), mtime.as_millis());
  if spec.etag {
    headers.insert(header::ETAG, HeaderValue::from_str(&etag).unwrap());
  }

  if is_fresh(
    h,
    spec.etag.then_some(etag.as_str()),
    spec.last_modified.then_some(mtime.as_secs()),
  ) {
    return Outcome::Served(respond(StatusCode::NOT_MODIFIED, headers, Bytes::new()));
  }

  let ext = full
    .extension()
    .and_then(|e| e.to_str())
    .map(|e| e.to_ascii_lowercase())
    .unwrap_or_default();
  let ctype = mime.get(&ext).map_or("application/octet-stream", String::as_str);
  headers.insert(
    header::CONTENT_TYPE,
    HeaderValue::from_str(ctype).unwrap_or(HeaderValue::from_static("application/octet-stream")),
  );
  headers.insert(header::CONTENT_LENGTH, HeaderValue::from(meta.len()));
  if parts.method == Method::HEAD {
    return Outcome::Served(respond(StatusCode::OK, headers, Bytes::new()));
  }
  match tokio::fs::read(&full).await {
    // The file may have changed size between stat and read: trust the bytes.
    Ok(bytes) => {
      headers.insert(header::CONTENT_LENGTH, HeaderValue::from(bytes.len()));
      Outcome::Served(respond(StatusCode::OK, headers, Bytes::from(bytes)))
    }
    Err(_) => Outcome::Pass,
  }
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
fn safe_relative(path: &str) -> Option<PathBuf> {
  let decoded = percent_decode(path)?;
  let rel = decoded.strip_prefix('/')?;
  if rel.is_empty() || rel.ends_with('/') || rel.contains(['\\', '\0']) {
    return None;
  }
  let mut out = PathBuf::new();
  for seg in rel.split('/') {
    if seg.is_empty() || seg.starts_with('.') || (cfg!(windows) && seg.contains(':')) {
      return None;
    }
    out.push(seg);
  }
  Some(out)
}

fn percent_decode(s: &str) -> Option<String> {
  let bytes = s.as_bytes();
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
  String::from_utf8(out).ok()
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
