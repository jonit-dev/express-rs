//! `compression()` in Rust: the same decisions as the npm `compression` 1.8 package, on the
//! full response body (the shim buffers JS responses until `res.end`).
use std::{cell::RefCell, collections::HashMap, io::Write};

use flate2::{Compress, Compression, Crc, FlushCompress, Status};

use http_body_util::Full;
use hyper::{
  body::Bytes,
  header::{self, HeaderMap, HeaderValue},
  http::{request::Parts, response},
  Method, Response,
};
use napi_derive::napi;

#[napi(object)]
pub struct CompressSpec {
  pub threshold: u32,
  /// `type\t1|0` lines: mime-db's `compressible` field, as the `compressible` package reads it.
  pub table: String,
}

pub struct Compressor {
  threshold: f64,
  table: HashMap<String, bool>,
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Encoding {
  Br,
  Gzip,
  Deflate,
  Identity,
}

/// What `plan` decided for a finished response.
pub enum Plan {
  /// Send as is (headers already carry `Vary` where the package adds it).
  Plain(response::Parts, Bytes),
  /// Send `encode(enc, body)`; the headers are marked.
  Encode(response::Parts, Bytes, Encoding),
}

/// What the request allows, taken before the request moves to JS.
pub struct Choice {
  encoding: Encoding,
  head: bool,
}

impl Compressor {
  pub fn new(spec: CompressSpec) -> Self {
    let table = spec.table.lines().filter_map(|l| l.split_once('\t'));
    Self {
      threshold: spec.threshold as f64,
      table: table.map(|(t, c)| (t.to_owned(), c == "1")).collect(),
    }
  }

  pub fn choose(parts: &Parts) -> Choice {
    let mut iter = parts.headers.get_all(header::ACCEPT_ENCODING).iter();
    let encoding = match (iter.next(), iter.next()) {
      (Some(v), None) => {
        fast_encoding(v.as_bytes()).unwrap_or_else(|| v.to_str().ok().map_or(Encoding::Identity, negotiate))
      }
      (None, _) => Encoding::Identity,
      (Some(_), Some(_)) => {
        let accept: Vec<_> = parts
          .headers
          .get_all(header::ACCEPT_ENCODING)
          .iter()
          .filter_map(|v| v.to_str().ok())
          .collect();
        negotiate(&accept.join(", "))
      }
    };
    Choice {
      encoding,
      head: parts.method == Method::HEAD,
    }
  }

  /// RX-16: true when `stream_encoding` would neither compress nor add `Vary` (e.g. `text/event-stream`).
  pub(crate) fn stream_untouched(&self, status: u16, headers: &str) -> bool {
    if status < 200 || status == 204 || status == 304 {
      return true;
    }
    let (mut ctype, mut cc) = (None, None);
    for line in headers.split('\n') {
      if let Some((k, v)) = line.split_once(':') {
        if k.eq_ignore_ascii_case("content-type") {
          ctype.get_or_insert(v);
        } else if k.eq_ignore_ascii_case("cache-control") {
          cc.get_or_insert(v);
        }
      }
    }
    !ctype.is_some_and(|t| self.compressible(t)) || cc.is_some_and(|c| c.split(',').any(|d| d.trim() == "no-transform"))
  }

  /// RX-08: the encoding for a streamed response, decided on its head (length unknown, as the
  /// npm package sees a `res.write()` response). Marks the headers when it compresses.
  pub fn stream_encoding(&self, choice: &Choice, status: u16, h: &mut HeaderMap) -> Option<StreamEncoder> {
    let has_body = status >= 200 && status != 204 && status != 304;
    let enc = self.decide(h, choice, f64::INFINITY).filter(|_| has_body)?;
    mark(h, enc);
    Some(StreamEncoder::new(enc))
  }

  pub async fn apply_parts(&self, choice: &Choice, head: response::Parts, bytes: Bytes) -> Response<Full<Bytes>> {
    match self.plan(head, bytes, choice) {
      Plan::Plain(head, bytes) => Response::from_parts(head, Full::new(bytes)),
      Plan::Encode(head, bytes, enc) => {
        // Big bodies compress off the runtime threads so other connections keep moving.
        let out = if bytes.len() > 256 * 1024 {
          match tokio::task::spawn_blocking(move || encode(enc, &bytes)).await {
            Ok(out) => out,
            // The encoder panicked: the head already says br/gzip, so fail the request instead of a corrupt 200.
            Err(_) => return crate::server::plain(hyper::StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error"),
          }
        } else {
          encode(enc, &bytes)
        };
        Response::from_parts(head, Full::new(out))
      }
    }
  }

  /// The cheap half of `apply`: decides and marks the headers, leaves the encoding to the caller.
  /// The libuv lane runs the encoding on the Tokio pool (RX-23).
  pub fn plan(&self, mut head: response::Parts, bytes: Bytes, choice: &Choice) -> Plan {
    let has_body = !bytes.is_empty()
      && !head.status.is_informational()
      && head.status.as_u16() != 204
      && head.status.as_u16() != 304;
    let Some(enc) = self
      .decide(&mut head.headers, choice, bytes.len() as f64)
      .filter(|_| has_body)
    else {
      return Plan::Plain(head, bytes);
    };
    mark(&mut head.headers, enc);
    Plan::Encode(head, bytes, enc)
  }

  /// compression's onHeaders order: filter, no-transform, Vary, threshold, encoded, HEAD, negotiate.
  pub(crate) fn decide(&self, h: &mut HeaderMap, choice: &Choice, len: f64) -> Option<Encoding> {
    let ctype = h.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok());
    if !ctype.is_some_and(|t| self.compressible(t)) || no_transform(h) {
      return None;
    }
    vary(h, "Accept-Encoding");
    let declared = h
      .get(header::CONTENT_LENGTH)
      .map(|v| js_number(v.to_str().unwrap_or("x")));
    let encoded = h
      .get(header::CONTENT_ENCODING)
      .is_some_and(|v| v.as_bytes() != b"identity");
    let small = declared.map_or(len, |n| n) < self.threshold;
    (!small && !encoded && !choice.head && choice.encoding != Encoding::Identity).then_some(choice.encoding)
  }

  fn compressible(&self, ctype: &str) -> bool {
    let essence = ctype.trim_start().split([';', ' ', '\t']).next().unwrap_or("");
    let essence = essence.to_ascii_lowercase();
    match self.table.get(&essence) {
      Some(&c) => c,
      None => essence.starts_with("text/") || ["+json", "+text", "+xml"].iter().any(|s| essence.ends_with(s)),
    }
  }
}

pub(crate) fn mark(h: &mut HeaderMap, enc: Encoding) {
  let name = match enc {
    Encoding::Br => "br",
    Encoding::Gzip => "gzip",
    _ => "deflate",
  };
  h.insert(header::CONTENT_ENCODING, HeaderValue::from_static(name));
  h.remove(header::CONTENT_LENGTH);
}

/// Compresses a streamed body chunk by chunk. Each chunk is flushed (sync flush), so an SSE event
/// reaches the client at once, as `res.flush()` does with the npm package.
pub enum StreamEncoder {
  Gzip(flate2::write::GzEncoder<Vec<u8>>),
  Deflate(flate2::write::ZlibEncoder<Vec<u8>>),
  Br(Box<brotli::CompressorWriter<Vec<u8>>>),
}

impl StreamEncoder {
  fn new(enc: Encoding) -> Self {
    match enc {
      Encoding::Br => Self::Br(Box::new(brotli::CompressorWriter::new(Vec::new(), 4096, 4, 22))),
      Encoding::Gzip => Self::Gzip(flate2::write::GzEncoder::new(
        Vec::new(),
        flate2::Compression::default(),
      )),
      _ => Self::Deflate(flate2::write::ZlibEncoder::new(
        Vec::new(),
        flate2::Compression::default(),
      )),
    }
  }

  pub fn chunk(&mut self, bytes: &[u8]) -> Bytes {
    // Writing to a Vec cannot fail.
    let out = match self {
      Self::Gzip(w) => w.write_all(bytes).and_then(|_| w.flush()).map(|_| w.get_mut()),
      Self::Deflate(w) => w.write_all(bytes).and_then(|_| w.flush()).map(|_| w.get_mut()),
      Self::Br(w) => w.write_all(bytes).and_then(|_| w.flush()).map(|_| w.get_mut()),
    };
    out.map(|v| Bytes::from(std::mem::take(v))).unwrap_or_default()
  }

  pub fn finish(self) -> Bytes {
    let out = match self {
      Self::Gzip(w) => w.finish(),
      Self::Deflate(w) => w.finish(),
      Self::Br(w) => Ok(w.into_inner()),
    };
    Bytes::from(out.unwrap_or_default())
  }
}

// A whole-body gzip/deflate reply goes through one zlib stream per thread: building a fresh
// stream per reply allocates and zeroes ~192 KiB of window/prev/hash state (14.1% of api's CPU
// in the 2026-12-14 profile), while reset() reuses it and keeps the same bytes.
// ponytail: one stream per (thread, encoding); a per-core pool only matters with many blocking workers.
thread_local! {
  static ENCODERS: RefCell<Encoders> = RefCell::new(Encoders::new());
}

const GZIP_HEADER: [u8; 10] = [0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 255];

struct Encoders {
  gzip: Compress,
  deflate: Compress,
  crc: Crc,
  out: Vec<u8>,
}

impl Encoders {
  fn new() -> Self {
    let level = Compression::default();
    Self {
      gzip: Compress::new(level, false),
      deflate: Compress::new(level, true),
      crc: Crc::new(),
      out: Vec::new(),
    }
  }

  fn encode(&mut self, enc: Encoding, bytes: &[u8]) -> Option<Bytes> {
    let Self {
      gzip,
      deflate,
      crc,
      out,
    } = self;
    out.clear();
    out.reserve(bytes.len() / 2 + 64 + GZIP_HEADER.len() + 8);
    if enc == Encoding::Gzip {
      out.extend_from_slice(&GZIP_HEADER);
    }
    let comp = if enc == Encoding::Gzip { gzip } else { deflate };
    let mut consumed = 0usize;
    let mut finished = false;
    for _ in 0..64 {
      match comp.compress_vec(&bytes[consumed..], out, FlushCompress::Finish) {
        Ok(Status::StreamEnd) => {
          finished = true;
          break;
        }
        Ok(_) => {
          consumed = (comp.total_in() as usize).min(bytes.len());
          let free = out.capacity() - out.len();
          out.reserve(free.max(bytes.len() - consumed).max(1024));
        }
        Err(_) => break,
      }
    }
    let result = if finished {
      if enc == Encoding::Gzip {
        crc.reset();
        crc.update(bytes);
        out.extend_from_slice(&crc.sum().to_le_bytes());
        out.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
      }
      Some(Bytes::copy_from_slice(out))
    } else {
      None
    };
    comp.reset();
    result
  }
}

pub fn encode(enc: Encoding, bytes: &[u8]) -> Bytes {
  if enc != Encoding::Br {
    if let Ok(Some(out)) = ENCODERS.try_with(|cell| cell.try_borrow_mut().ok()?.encode(enc, bytes)) {
      return out;
    }
  }
  encode_one_shot(enc, bytes)
}

fn encode_one_shot(enc: Encoding, bytes: &[u8]) -> Bytes {
  let cap = bytes.len() / 2 + 64;
  let out = match enc {
    Encoding::Br => {
      let lgwin = bytes
        .len()
        .saturating_add(16)
        .max(1024)
        .next_power_of_two()
        .trailing_zeros()
        .clamp(10, 22);
      let mut w = brotli::CompressorWriter::new(Vec::with_capacity(cap), 4096, 4, lgwin);
      w.write_all(bytes).and_then(|_| w.flush()).map(|_| w.into_inner())
    }
    Encoding::Gzip => {
      let mut w = flate2::write::GzEncoder::new(Vec::with_capacity(cap), flate2::Compression::default());
      w.write_all(bytes).and_then(|_| w.finish())
    }
    _ => {
      let mut w = flate2::write::ZlibEncoder::new(Vec::with_capacity(cap), flate2::Compression::default());
      w.write_all(bytes).and_then(|_| w.finish())
    }
  };
  // Writing to a Vec cannot fail.
  Bytes::from(out.unwrap_or_default())
}

fn fast_encoding(raw: &[u8]) -> Option<Encoding> {
  match raw {
    b"br" | b"gzip, deflate, br" | b"br, gzip" | b"gzip, br" => Some(Encoding::Br),
    b"gzip" | b"gzip, deflate" => Some(Encoding::Gzip),
    b"deflate" => Some(Encoding::Deflate),
    b"identity" | b"" => Some(Encoding::Identity),
    _ => None,
  }
}

fn no_transform(h: &HeaderMap) -> bool {
  h.get(header::CACHE_CONTROL)
    .and_then(|v| v.to_str().ok())
    .is_some_and(|cc| cc.split(',').any(|d| d.trim() == "no-transform"))
}

/// The `vary` package: append `field` unless it, or `*`, is already listed.
pub(crate) fn vary(h: &mut HeaderMap, field: &str) {
  if h.get(header::VARY).is_none() {
    if field == "Accept-Encoding" {
      h.insert(header::VARY, HeaderValue::from_static("Accept-Encoding"));
      return;
    }
    if let Ok(v) = HeaderValue::from_str(field) {
      h.insert(header::VARY, v);
    }
    return;
  }
  let cur: Vec<_> = h.get_all(header::VARY).iter().filter_map(|v| v.to_str().ok()).collect();
  let cur = cur.join(", ");
  if cur
    .split(',')
    .map(str::trim)
    .any(|f| f == "*" || f.eq_ignore_ascii_case(field))
  {
    return;
  }
  let v = format!("{cur}, {field}");
  if let Ok(v) = HeaderValue::from_str(&v) {
    h.insert(header::VARY, v);
  }
}

/// JS `Number(s)`: NaN for anything that is not a whole number string.
fn js_number(s: &str) -> f64 {
  s.trim().parse().unwrap_or(f64::NAN)
}

/// JS `parseFloat`: the longest leading float prefix, or NaN.
fn parse_float(s: &str) -> f64 {
  let s = s.trim_start();
  (1..=s.len())
    .rev()
    .find_map(|n| s.get(..n)?.parse::<f64>().ok())
    .unwrap_or(f64::NAN)
}

/// JS `a || b` on numbers.
fn or(a: f64, b: f64) -> f64 {
  if a == 0.0 || a.is_nan() {
    b
  } else {
    a
  }
}

struct Accept {
  name: String,
  q: f64,
  i: usize,
}

/// negotiator 0.6.5 `encoding(['br','gzip','deflate','identity'], ['br','gzip'])`, plus
/// compression's rule that a missing or empty header means identity.
fn negotiate(header: &str) -> Encoding {
  if header.is_empty() {
    return Encoding::Identity;
  }
  let accepts = parse_accept(header);
  let provided = [
    ("br", Encoding::Br),
    ("gzip", Encoding::Gzip),
    ("deflate", Encoding::Deflate),
    ("identity", Encoding::Identity),
  ];
  let ranked = provided.iter().filter_map(|&(name, enc)| {
    let (s, q, o) = priority(name, &accepts)?;
    (q > 0.0).then_some((enc, name, s, q, o))
  });
  let pref = |n: &str| ["br", "gzip"].iter().position(|p| *p == n);
  ranked
    .min_by(|a, b| {
      let by_q = b.3.partial_cmp(&a.3).unwrap_or(std::cmp::Ordering::Equal);
      by_q.then_with(|| match (pref(a.1), pref(b.1)) {
        (Some(x), Some(y)) => x.cmp(&y),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => b.2.cmp(&a.2).then(a.4.cmp(&b.4)),
      })
    })
    .map_or(Encoding::Identity, |r| r.0)
}

fn parse_accept(header: &str) -> Vec<Accept> {
  let parts: Vec<_> = header.split(',').collect();
  let mut out: Vec<Accept> = parts
    .iter()
    .enumerate()
    .filter_map(|(i, raw)| {
      let raw = raw.trim();
      let (name, params) = raw.split_once(';').map_or((raw, None), |(n, p)| (n, Some(p)));
      let name = name.trim();
      if name.is_empty() || name.contains(char::is_whitespace) {
        return None;
      }
      let q = params
        .and_then(|p| {
          p.split(';')
            .map(|kv| kv.trim().split('=').collect::<Vec<_>>())
            .find(|kv| kv[0] == "q")
        })
        .map_or(1.0, |kv| parse_float(kv.get(1).unwrap_or(&"")));
      Some(Accept {
        name: name.to_owned(),
        q,
        i,
      })
    })
    .collect();
  if !out.iter().any(|a| a.name.eq_ignore_ascii_case("identity")) {
    let min_q = out.iter().fold(1.0f64, |m, a| m.min(or(a.q, 1.0)));
    out.push(Accept {
      name: "identity".into(),
      q: min_q,
      i: parts.len(),
    });
  }
  out
}

/// Best (specificity, q, order) match for `name`, as negotiator's getEncodingPriority.
fn priority(name: &str, accepts: &[Accept]) -> Option<(u8, f64, i64)> {
  let mut best: Option<(u8, f64, i64)> = None;
  for a in accepts {
    let s = if a.name.eq_ignore_ascii_case(name) {
      1
    } else if a.name == "*" {
      0
    } else {
      continue;
    };
    let (bs, bq, bo) = best.unwrap_or((0, 0.0, -1));
    let d = or(or((bs as f64) - (s as f64), bq - a.q), (bo - a.i as i64) as f64);
    if d < 0.0 {
      best = Some((s, a.q, a.i as i64));
    }
  }
  best
}

#[cfg(test)]
mod tests {
  use super::{negotiate, Encoding::*};

  #[test]
  fn negotiates_like_negotiator() {
    assert_eq!(negotiate(""), Identity);
    assert_eq!(negotiate("gzip"), Gzip);
    assert_eq!(negotiate("gzip, deflate, br"), Br);
    assert_eq!(negotiate("deflate, gzip"), Gzip);
    assert_eq!(negotiate("deflate"), Deflate);
    assert_eq!(negotiate("identity"), Identity);
    assert_eq!(negotiate("br;q=0.5, gzip;q=0.8"), Gzip);
    assert_eq!(negotiate("*"), Br);
    assert_eq!(negotiate("gzip;q=0, *;q=0.1"), Br);
    assert_eq!(negotiate("gzip;q=0, br;q=0, deflate;q=0"), Identity);
    assert_eq!(negotiate("identity;q=0"), Identity);
  }

  #[test]
  fn reused_gzip_and_deflate_match_a_fresh_encoder_and_round_trip() {
    use flate2::read::{GzDecoder, ZlibDecoder};
    use std::io::Read;
    let small = br#"{"id":"7","items":[1,2,3]}"#.to_vec();
    // 300 KiB of incompressible bytes forces the reused buffer to grow mid-stream.
    let big: Vec<u8> = (0..300_000u32)
      .map(|i| (i.wrapping_mul(2654435761) >> 16) as u8)
      .collect();
    for enc in [super::Encoding::Gzip, super::Encoding::Deflate] {
      for body in [&small, &big, &small] {
        let got = super::encode(enc, body);
        assert_eq!(
          got,
          super::encode_one_shot(enc, body),
          "{enc:?} differs from a fresh encoder"
        );
        let mut plain = Vec::new();
        let read = match enc {
          super::Encoding::Gzip => GzDecoder::new(&got[..]).read_to_end(&mut plain),
          _ => ZlibDecoder::new(&got[..]).read_to_end(&mut plain),
        };
        read.unwrap();
        assert_eq!(&plain, body, "{enc:?} round trip");
      }
    }
  }

  #[test]
  fn fast_encoding_matches_negotiator() {
    for raw in [
      "br",
      "gzip, deflate, br",
      "br, gzip",
      "gzip, br",
      "gzip",
      "gzip, deflate",
      "deflate",
      "identity",
      "",
    ] {
      assert_eq!(super::fast_encoding(raw.as_bytes()), Some(negotiate(raw)), "{raw}");
    }
    let req = hyper::Request::builder()
      .header("accept-encoding", "gzip")
      .header("accept-encoding", "br")
      .body(())
      .unwrap();
    let choice = super::Compressor::choose(&req.into_parts().0);
    assert_eq!(choice.encoding, Br);
  }
}
