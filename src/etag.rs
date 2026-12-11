//! RX-29: Express's default ETag, computed in Rust. `W/"<len hex>-<base64(sha1(body))[0..27]>"`, byte for byte what the
//! `etag` package gives for a string or Buffer. Hashed per reply over the fresh body, no cache.
use ring::digest::{digest, SHA1_FOR_LEGACY_USE_ONLY};

const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// The ETag header value for `body`: weak (`W/` prefix) or strong.
pub fn etag(body: &[u8], weak: bool) -> String {
  let sum = digest(&SHA1_FOR_LEGACY_USE_ONLY, body);
  // 20 bytes of SHA-1 encode to 27 base64 characters plus one `=` that the package cuts off.
  let mut out = String::with_capacity(48);
  if weak {
    out.push_str("W/");
  }
  out.push_str(&format!("\"{:x}-", body.len()));
  for chunk in sum.as_ref().chunks(3) {
    let n = chunk
      .iter()
      .enumerate()
      .fold(0u32, |acc, (i, b)| acc | (u32::from(*b) << (16 - 8 * i)));
    for i in 0..=chunk.len() {
      out.push(char::from(ALPHABET[((n >> (18 - 6 * i)) & 63) as usize]));
    }
  }
  out.push('"');
  out
}

#[cfg(test)]
mod tests {
  use super::etag;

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
