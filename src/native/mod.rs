//! Rust-native stages that run before JS (RX-03). JS registers them at listen time,
//! and only for the leading run of native middleware (Express order is kept).
pub mod body;
pub mod cache;
pub mod compress;
pub mod cors;
pub(crate) mod middleware;
pub mod multipart;
pub mod rate_limit;
pub mod static_files;
pub mod validate;

/// One response stage, in Express order. A compression stage covers only the stages after it.
pub enum Stage {
  Static(static_files::StaticStage),
  Cors(cors::CorsSpec),
  Compress(compress::Compressor),
}

/// RX-19: stages that answer from shared state with no I/O. They run before the stages above, on the V8 thread of the
/// libuv lane too. JS registers one only when it comes before every other native stage but body parsers.
pub enum Inline {
  RateLimit(rate_limit::RateLimitStage),
  Cache(cache::CacheStage),
}

impl Inline {
  pub fn answer(
    &self,
    parts: &hyper::http::request::Parts,
    ip: std::net::IpAddr,
    powered_by: bool,
  ) -> Option<hyper::Response<http_body_util::Full<hyper::body::Bytes>>> {
    match self {
      Self::RateLimit(s) => s.reject(ip, powered_by),
      Self::Cache(s) => s.answer(parts),
    }
  }
}

impl crate::server::Native {
  /// RX-25: lowers the routes of `spec` that the analyzer proves; returns how many.
  pub(crate) fn set_lowered(
    &mut self,
    spec: &crate::lower::LowerSpec,
    on: std::sync::Arc<std::sync::atomic::AtomicBool>,
  ) -> u32 {
    self.lowered = crate::lower::Lowered::build(spec, on);
    self.lowered.len() as u32
  }

  /// The first inline stage that answers this request.
  pub(crate) fn answer_inline(
    &self,
    parts: &hyper::http::request::Parts,
    ip: std::net::IpAddr,
  ) -> Option<hyper::Response<http_body_util::Full<hyper::body::Bytes>>> {
    self
      .inline
      .iter()
      .find_map(|s| s.answer(parts, ip, self.powered_by))
      .or_else(|| self.lowered.answer(parts, self.powered_by))
  }

  /// RX-25: a lowered route that reads `req.body`, answered once the JSON parser buffered the body.
  pub(crate) fn answer_with_body(
    &self,
    parts: &hyper::http::request::Parts,
    body: &crate::request::RequestBody,
  ) -> Option<hyper::Response<http_body_util::Full<hyper::body::Bytes>>> {
    self
      .lowered
      .answer_body(parts, body.buffered.as_deref()?, self.powered_by)
  }

  pub(crate) fn add_rate_limit(
    &mut self,
    limiter: &rate_limit::RateLimiter,
    message: &str,
    etag: &str,
  ) -> napi::Result<()> {
    let stage = rate_limit::RateLimitStage::new(limiter, message, etag)
      .ok_or_else(|| napi::Error::from_reason("rateLimit: invalid response head"))?;
    self.inline.push(Inline::RateLimit(stage));
    Ok(())
  }
}
