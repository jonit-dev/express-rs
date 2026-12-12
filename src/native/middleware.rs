//! Only simple unsigned pairs use the compact frame. npm handles decoding,
//! quoted values and JSON. No HTTP field can contain a frame separator.
use napi_derive::napi;

pub(crate) fn append_cookies(out: &mut String, cookie: &str) -> Option<()> {
  if cookie.is_empty() {
    return Some(());
  }
  if !cookie.is_ascii() || cookie.contains(['%', '"', '\n', '\r']) {
    return None;
  }
  for pair in cookie.split(';') {
    let (name, value) = pair.split_once('=')?;
    let name = name.trim_matches([' ', '\t']);
    let value = value.trim_matches([' ', '\t']);
    if name.is_empty() || name == "__proto__" || value.starts_with("j:") {
      return None;
    }
    out.push('\n');
    out.push_str(name);
    out.push('\n');
    out.push_str(value);
  }
  Some(())
}

// Input fields are either validated by the HTTP parser or escaped Morgan tokens.
// Sample the clock at completion, not when the request was received.
#[napi(catch_unwind, skip_typescript)]
pub fn combined_line(
  ip: String,
  url: String,
  status: String,
  length: String,
  referer: String,
  agent: String,
) -> String {
  let date = httpdate::fmt_http_date(std::time::SystemTime::now());
  let (day, month, year, time) = (&date[5..7], &date[8..11], &date[12..16], &date[17..25]);
  format!(
    r#"{ip} - - [{day}/{month}/{year}:{time} +0000] "GET {url} HTTP/1.1" {status} {length} "{referer}" "{agent}""#
  )
}

#[test]
fn simple_cookie_frame_or_package() {
  let mut text = String::new();
  assert_eq!(append_cookies(&mut text, "sid=123; sid=456; k= a=b "), Some(()));
  assert_eq!(text, "\nsid\n123\nsid\n456\nk\na=b");
  for value in ["a= j:42", "x=%2A", "__proto__=x", "x=\"y\"", "x=a\ny=z", "missing"] {
    assert!(append_cookies(&mut String::new(), value).is_none());
  }
}
