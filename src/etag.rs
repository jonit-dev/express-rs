//! RX-29: Express's default ETag, computed in Rust. `W/"<len hex>-<base64(sha1(body))[0..27]>"`, byte for byte what the
//! `etag` package gives for a string or Buffer. Hashed per reply over the fresh body, no cache.
use sha1::{Digest, Sha1};

const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// The ETag header value for `body`: weak (`W/` prefix) or strong.
pub fn etag(body: &[u8], weak: bool) -> String {
  let mut out = String::with_capacity(48);
  append(&mut out, body, weak);
  out
}

/// Write into the HTTP response buffer directly on the libuv lane.
pub fn append(out: &mut String, body: &[u8], weak: bool) {
  use std::fmt::Write;

  if weak {
    out.push_str("W/");
  }
  write!(out, "\"{:x}-", body.len()).unwrap();
  let sum = Sha1::digest(body);
  // SHA-1 has six full triples and two final bytes. Express omits the padding.
  let mut digit = |n: u8| out.push(char::from(ALPHABET[usize::from(n & 63)]));
  for &[a, b, c] in sum.as_slice().as_chunks::<3>().0 {
    digit(a >> 2);
    digit(a << 4 | b >> 4);
    digit(b << 2 | c >> 6);
    digit(c);
  }
  digit(sum[18] >> 2);
  digit(sum[18] << 4 | sum[19] >> 4);
  digit(sum[19] << 2);
  out.push('"');
}

#[cfg(test)]
mod tests {
  use super::etag;

  #[test]
  fn append_preserves_the_prefix_and_hashes_utf8_bytes() {
    let mut wire = String::from("etag: ");
    super::append(&mut wire, "😀".repeat(1024).as_bytes(), true);
    assert_eq!(wire, r#"etag: W/"1000-G8SYYqvIBJTffw9MTH6eDWOQ0v0""#);
  }

  #[test]
  fn matches_the_etag_package() {
    // Vectors from the `etag` package (and lib/etag.js) for the same bodies.
    assert_eq!(etag(b"", false), "\"0-2jmj7l5rSw0yVb/vlWAYkK/YBwk\"");
    assert_eq!(
      etag(br#"{"id":"42","q":"x","n":1}"#, true),
      "W/\"19-hZruhBFyqrpRLTVqoxq22l5tak8\""
    );
  }
}
