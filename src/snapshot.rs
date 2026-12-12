//! Opt-in JSON snapshots (`express.snapshot`). The app hands over a frozen copy of plain data once.
//! Rust keeps it as typed values and writes every string and number again for each response.
//! No encoded bytes are kept between responses. A reply frame that starts with NUL holds
//! markers `-0e<id>` outside strings. `JSON.stringify` never writes `-0`, so a marker is unambiguous.
use std::{
  collections::HashMap,
  fmt::Write,
  ops::Range,
  sync::{
    atomic::{AtomicU32, Ordering},
    Arc, LazyLock, Mutex,
  },
};

use napi::bindgen_prelude::*;
use napi_derive::napi;

enum Node {
  Raw(String),
  Text(String),
  Number(f64),
}

pub(crate) struct Tree {
  nodes: Vec<Node>,
  size: usize,
}

static SNAPSHOTS: LazyLock<Mutex<HashMap<u32, Arc<Tree>>>> = LazyLock::new(Default::default);
static NEXT: AtomicU32 = AtomicU32::new(1);

impl Tree {
  // `kinds` is the JSON text with \u{1} for the next string and \u{2} for the next number.
  fn new(kinds: &str, strings: Vec<String>, numbers: Vec<f64>) -> Option<Self> {
    let (mut strings, mut numbers) = (strings.into_iter(), numbers.into_iter());
    let mut nodes = Vec::new();
    for c in kinds.chars() {
      match c {
        '\u{1}' => nodes.push(Node::Text(strings.next()?)),
        '\u{2}' => nodes.push(Node::Number(numbers.next()?)),
        c => match nodes.last_mut() {
          Some(Node::Raw(raw)) => raw.push(c),
          _ => nodes.push(Node::Raw(c.into())),
        },
      }
    }
    let mut tree = Self { nodes, size: 0 };
    tree.size = tree.write_len();
    (strings.next().is_none() && numbers.next().is_none()).then_some(tree)
  }

  fn write_len(&self) -> usize {
    let mut out = String::new();
    self.write(&mut out);
    out.len()
  }

  fn write(&self, out: &mut String) {
    for node in &self.nodes {
      match node {
        Node::Raw(raw) => out.push_str(raw),
        Node::Text(text) => quote(text, out),
        Node::Number(n) => number(*n, out),
      }
    }
  }
}

// JSON.stringify escaping for a well-formed string (JS rejects lone surrogates before Rust sees them).
fn quote(text: &str, out: &mut String) {
  out.push('"');
  let mut start = 0;
  for (i, b) in text.bytes().enumerate() {
    let short = match b {
      b'"' => "\\\"",
      b'\\' => "\\\\",
      b'\n' => "\\n",
      b'\r' => "\\r",
      b'\t' => "\\t",
      8 => "\\b",
      12 => "\\f",
      0..=31 => "",
      _ => continue,
    };
    out.push_str(&text[start..i]);
    if short.is_empty() {
      write!(out, "\\u{b:04x}").unwrap();
    } else {
      out.push_str(short);
    }
    start = i + 1;
  }
  out.push_str(&text[start..]);
  out.push('"');
}

// ECMAScript Number::toString: fixed notation for 1e-6 <= |n| < 1e21, otherwise d.ddde±x.
// Rust also prints the shortest digits that round-trip. JSON.parse never yields NaN or Infinity.
fn number(n: f64, out: &mut String) {
  if n == 0.0 {
    out.push('0');
  } else if (1e-6..1e21).contains(&n.abs()) {
    write!(out, "{n}").unwrap();
  } else {
    let start = out.len();
    write!(out, "{n:e}").unwrap();
    let e = start + out[start..].find('e').unwrap();
    if out.as_bytes().get(e + 1) != Some(&b'-') {
      out.insert(e + 1, '+');
    }
  }
}

/// A reply frame with every snapshot it names, resolved on the JS thread while the snapshots are alive.
pub struct Frame {
  text: String,
  parts: Vec<(Range<usize>, Arc<Tree>)>,
}

impl Frame {
  pub(crate) fn resolve(text: String) -> Result<Self> {
    Self::lookup(text).ok_or_else(|| Error::from_reason("unknown JSON snapshot"))
  }

  fn lookup(mut text: String) -> Option<Self> {
    if !text.starts_with('\0') {
      return Some(Self {
        text,
        parts: Vec::new(),
      });
    }
    text.remove(0);
    let registry = crate::panic::lock(&SNAPSHOTS);
    let parts = markers(&text)
      .map(|(range, id)| Some((range, registry.get(&id)?.clone())))
      .collect::<Option<Vec<_>>>()?;
    Some(Self { text, parts })
  }

  /// Writes every snapshot again. Safe on any thread.
  pub(crate) fn expand(self) -> String {
    if self.parts.is_empty() {
      return self.text;
    }
    let size = self.parts.iter().map(|(_, t)| t.size).sum::<usize>();
    let mut out = String::with_capacity(self.text.len() + size);
    let mut at = 0;
    for (range, tree) in &self.parts {
      out.push_str(&self.text[at..range.start]);
      tree.write(&mut out);
      at = range.end;
    }
    out.push_str(&self.text[at..]);
    out
  }
}

pub(crate) fn expand(text: String) -> Option<String> {
  Frame::lookup(text).map(Frame::expand)
}

fn register(tree: Tree) -> u32 {
  let id = NEXT.fetch_add(1, Ordering::Relaxed);
  crate::panic::lock(&SNAPSHOTS).insert(id, Arc::new(tree));
  id
}

// Finds `-0e<id>` outside JSON strings.
fn markers(text: &str) -> impl Iterator<Item = (Range<usize>, u32)> + '_ {
  let b = text.as_bytes();
  let (mut i, mut quoted) = (0, false);
  std::iter::from_fn(move || {
    while i < b.len() {
      let at = i;
      i += 1;
      match b[at] {
        b'\\' if quoted => i += 1,
        b'"' => quoted = !quoted,
        b'-' if !quoted && b[i..].starts_with(b"0e") => {
          let digits = b[i + 2..].iter().take_while(|c| c.is_ascii_digit()).count();
          i += 2 + digits;
          return Some((at..i, text[at + 3..i].parse().ok()?));
        }
        _ => {}
      }
    }
    None
  })
}

/// Rust copy of one frozen snapshot. JS keeps it alive exactly as long as the frozen value.
#[napi]
pub struct JsonSnapshot {
  id: u32,
}

#[napi]
impl JsonSnapshot {
  #[napi(constructor, catch_unwind)]
  pub fn new(kinds: String, strings: Vec<String>, numbers: Vec<f64>) -> Result<Self> {
    let tree = Tree::new(&kinds, strings, numbers).ok_or_else(|| Error::from_reason("malformed JSON snapshot"))?;
    Ok(Self { id: register(tree) })
  }

  #[napi(getter, catch_unwind)]
  pub fn id(&self) -> u32 {
    self.id
  }

  /// JS compares the Rust output with JSON.stringify once before it uses the snapshot.
  #[napi(catch_unwind)]
  pub fn matches(&self, expected: String) -> bool {
    expand(format!("\0-0e{}", self.id)).is_some_and(|text| text == expected)
  }
}

impl Drop for JsonSnapshot {
  fn drop(&mut self) {
    crate::panic::lock(&SNAPSHOTS).remove(&self.id);
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  fn text(n: f64) -> String {
    let mut out = String::new();
    number(n, &mut out);
    out
  }

  #[test]
  fn numbers_match_javascript() {
    let cases = [
      (0.0, "0"),
      (-0.0, "0"),
      (3.5, "3.5"),
      (70.0, "70"),
      (-12.25, "-12.25"),
      (0.1, "0.1"),
      (1e-7, "1e-7"),
      (1e-6, "0.000001"),
      (9e-7, "9e-7"),
      (1.5e-6, "0.0000015"),
      (1e21, "1e+21"),
      (1e20, "100000000000000000000"),
      (1.7976931348623157e308, "1.7976931348623157e+308"),
      (5e-324, "5e-324"),
      (123456789012345680000.0, "123456789012345680000"),
    ];
    for (n, js) in cases {
      assert_eq!(text(n), js, "{n}");
    }
  }

  #[test]
  fn strings_match_json_stringify() {
    let mut out = String::new();
    quote("a\"b\\c\n\r\t\u{8}\u{c}\u{1}\u{1f}\u{7f}é😀/", &mut out);
    assert_eq!(out, concat!(r#""a\"b\\c\n\r\t\b\f\u0001\u001f"#, "\u{7f}é😀/\""));
  }

  #[test]
  fn frames_splice_snapshots_outside_strings_only() {
    let tree = Tree::new("[{\u{1}:\u{2}},true,null]", vec!["k".into()], vec![2.5]).unwrap();
    let id = register(tree);
    let frame = format!("\0200{{\"a\":\"-0e{id}\\\"\",\"s\":-0e{id}}}");
    assert_eq!(
      expand(frame).unwrap(),
      format!("200{{\"a\":\"-0e{id}\\\"\",\"s\":[{{\"k\":2.5}},true,null]}}")
    );
    crate::panic::lock(&SNAPSHOTS).remove(&id);
    assert!(expand(format!("\0200-0e{id}")).is_none());
    assert_eq!(expand("200-0e1".into()).unwrap(), "200-0e1");
    assert!(Tree::new("[\u{1}]", vec![], vec![]).is_none());
  }
}
