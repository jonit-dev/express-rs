use std::sync::{
  atomic::{AtomicU64, Ordering},
  Arc,
};

use hyper::header::{HeaderName, HeaderValue};

use napi::bindgen_prelude::*;
use napi_derive::napi;

use crate::request::Request;

const WIDTH: u32 = 5;
static FLUSHES: AtomicU64 = AtomicU64::new(0);
static FRAMES: AtomicU64 = AtomicU64::new(0);

#[napi(catch_unwind)]
pub fn reply_flush_count() -> i64 {
  FLUSHES.load(Ordering::Relaxed) as i64
}

#[napi(catch_unwind)]
pub fn reply_frame_count() -> i64 {
  FRAMES.load(Ordering::Relaxed) as i64
}

pub(crate) type Fields = Arc<[(HeaderName, HeaderValue)]>;

/// Validated constant middleware fields. Each reply owns its dynamic headers.
#[napi]
pub struct PreparedHeaders {
  pub(crate) fields: Fields,
}

#[napi]
impl PreparedHeaders {
  #[napi(constructor, catch_unwind)]
  pub fn new(lines: String) -> Result<Self> {
    let mut fields = Vec::new();
    for line in lines.split_terminator('\n') {
      let invalid = || Error::from_reason("invalid middleware header");
      let (k, v) = line.split_once(':').ok_or_else(invalid)?;
      let name = HeaderName::from_bytes(k.as_bytes()).map_err(|_| invalid())?;
      let value = HeaderValue::from_str(v).map_err(|_| invalid())?;
      fields.push((name, value));
    }
    Ok(Self { fields: fields.into() })
  }
}

/// Flat [request, status, flags, headers, body] records in response-completion order.
#[napi(catch_unwind)]
pub fn flush_replies(
  frame: Array<'_>,
  block: Option<ClassInstance<'_, PreparedHeaders>>,
) -> Result<Either<Null, Buffer>> {
  if !frame.len().is_multiple_of(WIDTH) {
    return Err(Error::from_reason("incomplete reply frame"));
  }
  let count = frame.len() / WIDTH;
  let mut failed = None;
  for i in 0..count {
    let start = i * WIDTH;
    let status = field(&frame, start + 1)?;
    let flags: u8 = field(&frame, start + 2)?;
    let headers = field(&frame, start + 3)?;
    let mut request: ClassInstance<'_, Request> = field(&frame, start)?;
    let body = field(&frame, start + 4)?;
    let fields = if flags & 8 != 0 {
      Some(
        block
          .as_ref()
          .ok_or_else(|| Error::from_reason("missing middleware headers"))?
          .fields
          .clone(),
      )
    } else {
      None
    };
    if request.send_reply(status, headers, body, flags & 1 != 0, (flags >> 1) & 3, fields) != Some(true) {
      let mask = failed.get_or_insert_with(|| vec![0u8; (count as usize).div_ceil(8)]);
      mask[i as usize / 8] |= 1 << (i % 8);
    }
  }
  FLUSHES.fetch_add(1, Ordering::Relaxed);
  FRAMES.fetch_add(u64::from(count), Ordering::Relaxed);
  Ok(match failed {
    Some(mask) => Either::B(mask.into()),
    None => Either::A(Null),
  })
}

fn field<T: FromNapiValue>(frame: &Array<'_>, index: u32) -> Result<T> {
  frame
    .get(index)?
    .ok_or_else(|| Error::from_reason("missing reply field"))
}
