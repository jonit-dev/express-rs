//! Executes a `Program` for one request (RX-25). Every op is exact JS semantics for the values it accepts;
//! a value or input it does not model returns `None`, and the caller hands the untouched request to V8 (deopt).
use std::borrow::Cow;

use hyper::{header::HeaderName, HeaderMap};

use super::ir::{Op, Program, Value};

/// What a request gives the program. `params` are already percent-decoded; `headers` are read lazily, only
/// for a handler that asks for one.
pub struct Input<'a> {
  pub params: &'a [Cow<'a, str>],
  pub query: Option<&'a str>,
  pub headers: &'a HeaderMap,
  /// The parsed JSON body, when the handler reads `req.body` and the parser ran.
  pub body: Option<&'a serde_json::Map<String, serde_json::Value>>,
}

/// More pairs than this and `querystring.parse` may drop keys (maxKeys 1000): V8 decides.
const MAX_QUERY_PAIRS: usize = 1000;

/// Runs one path to its `Op::Reply`: the body value and the index of its reply shape.
pub fn run(program: &Program, input: &Input) -> Option<(Value, u8)> {
  let mut stack: Vec<Value> = Vec::with_capacity(8);
  let mut locals = vec![Value::Undefined; program.locals as usize];
  let mut pc = 0usize;
  while let Some(op) = program.ops.get(pc) {
    pc = match step(op, input, &mut stack, &mut locals)? {
      Flow::Next => pc + 1,
      Flow::At(target) => target,
      // A reply with anything but exactly one value on the stack is not one the analyzer built: let V8 answer.
      Flow::Reply(n) => return Some((stack.pop()?, n)).filter(|_| stack.is_empty()),
    };
  }
  // A path that ends without a reply never answered: let V8 answer it.
  None
}

/// Where the next op is: the one after this, a jump target, or the end of the path.
enum Flow {
  Next,
  At(usize),
  Reply(u8),
}

fn step(op: &Op, input: &Input, stack: &mut Vec<Value>, locals: &mut [Value]) -> Option<Flow> {
  match op {
    Op::Const(v) => stack.push(v.clone()),
    Op::Param(i) => stack.push(Value::Str(input.params.get(*i as usize)?.to_string())),
    Op::Query(name) => stack.push(query_value(input.query, name)?),
    Op::Header {
      name,
      fallback,
      empty_is_miss,
    } => stack.push(header(input.headers, name, fallback.as_ref(), *empty_is_miss)?),
    Op::BodyField(name) => stack.push(body_field(input.body, name)?),
    Op::DateNow => stack.push(Value::Num(now_ms())),
    Op::Random => stack.push(Value::Num(random())),
    Op::Load(i) => stack.push(locals.get(*i as usize)?.clone()),
    Op::Store(i) => *locals.get_mut(*i as usize)? = stack.pop()?,
    Op::Add => {
      let b = stack.pop()?;
      let a = stack.pop()?;
      stack.push(add(a, b)?);
    }
    Op::Concat(n) => {
      let parts = stack.split_off(stack.len().checked_sub(*n as usize)?);
      stack.push(Value::Str(concat(&parts)?));
    }
    Op::MakeObj(keys) => {
      let values = stack.split_off(stack.len().checked_sub(keys.len())?);
      stack.push(Value::Obj(keys.iter().cloned().zip(values).collect()));
    }
    Op::MakeArr(n) => {
      let items = stack.split_off(stack.len().checked_sub(*n as usize)?);
      stack.push(Value::Arr(items));
    }
    Op::Eq | Op::Ne => {
      let b = stack.pop()?;
      let a = stack.pop()?;
      let equal = strict_eq(&a, &b)?;
      stack.push(Value::Bool(if matches!(op, Op::Eq) { equal } else { !equal }));
    }
    Op::Lt | Op::Le | Op::Gt | Op::Ge => {
      let b = stack.pop()?;
      let a = stack.pop()?;
      let (Value::Num(a), Value::Num(b)) = (&a, &b) else {
        return None;
      };
      // NaN makes every comparison false, as in JS.
      let held = match op {
        Op::Lt => a < b,
        Op::Le => a <= b,
        Op::Gt => a > b,
        _ => a >= b,
      };
      stack.push(Value::Bool(held));
    }
    Op::JumpIfFalse(target) => {
      if !stack.pop()?.truthy() {
        return Some(Flow::At(*target as usize));
      }
    }
    Op::Jump(target) => return Some(Flow::At(*target as usize)),
    Op::Reply(n) => return Some(Flow::Reply(*n)),
  }
  Some(Flow::Next)
}

/// A top-level field of the parsed body, `undefined` when it is missing. A body that is not an object, or a
/// value the VM cannot hold (object, array, a float that would print differently), deopts.
fn body_field(body: Option<&serde_json::Map<String, serde_json::Value>>, name: &str) -> Option<Value> {
  let Some(value) = body?.get(name) else {
    return Some(Value::Undefined);
  };
  Some(match value {
    serde_json::Value::Null => Value::Null,
    serde_json::Value::Bool(b) => Value::Bool(*b),
    serde_json::Value::Number(n) => Value::Num(n.as_f64()?),
    serde_json::Value::String(s) => Value::Str(s.clone()),
    serde_json::Value::Array(_) | serde_json::Value::Object(_) => return None,
  })
}

/// A header value, `undefined` when the request has none. A name the request repeats and bytes that are not
/// UTF-8 deopt: Node joins repeats with ", " (and `set-cookie` is an array), which the VM does not model.
fn header(headers: &HeaderMap, name: &HeaderName, fallback: Option<&HeaderName>, empty_is_miss: bool) -> Option<Value> {
  if let Some(value) = single_header(headers, name, empty_is_miss)? {
    return Some(Value::Str(value.to_owned()));
  }
  if let Some(other) = fallback {
    if let Some(value) = single_header(headers, other, false)? {
      return Some(Value::Str(value.to_owned()));
    }
  }
  Some(Value::Undefined)
}

/// `Some(None)` when absent, `None` when the request repeats the header or its bytes are not UTF-8.
fn single_header<'h>(headers: &'h HeaderMap, name: &HeaderName, empty_is_miss: bool) -> Option<Option<&'h str>> {
  let mut all = headers.get_all(name).iter();
  let Some(first) = all.next() else {
    return Some(None);
  };
  if all.next().is_some() {
    return None;
  }
  // Node hands header bytes to JS as latin1, so any non-ASCII value would decode differently here.
  let bytes = first.as_bytes();
  if !bytes.is_ascii() {
    return None;
  }
  let value = std::str::from_utf8(bytes).ok()?;
  Some((!value.is_empty() || !empty_is_miss).then_some(value))
}

/// `===` over the values the VM holds. Reference identity for arrays and objects is not modelled, so they deopt.
fn strict_eq(a: &Value, b: &Value) -> Option<bool> {
  Some(match (a, b) {
    (Value::Arr(_) | Value::Obj(_), _) | (_, Value::Arr(_) | Value::Obj(_)) => return None,
    (Value::Undefined, Value::Undefined) | (Value::Null, Value::Null) => true,
    (Value::Bool(x), Value::Bool(y)) => x == y,
    (Value::Num(x), Value::Num(y)) => x == y,
    (Value::Str(x), Value::Str(y)) => x == y,
    _ => false,
  })
}

/// `Math.random()`: xorshift64* per thread, seeded from the OS through `RandomState`. Not for secrets, like V8's.
fn random() -> f64 {
  use std::{
    cell::Cell,
    collections::hash_map::RandomState,
    hash::{BuildHasher, Hasher},
  };
  thread_local! {
    static STATE: Cell<u64> = Cell::new(RandomState::new().build_hasher().finish() | 1);
  }
  STATE.with(|s| {
    let mut x = s.get();
    x ^= x >> 12;
    x ^= x << 25;
    x ^= x >> 27;
    s.set(x);
    (x.wrapping_mul(0x2545_f491_4f6c_dd1d) >> 11) as f64 / (1u64 << 53) as f64
  })
}

fn now_ms() -> f64 {
  std::time::SystemTime::now()
    .duration_since(std::time::UNIX_EPOCH)
    .map_or(0.0, |d| d.as_millis() as f64)
}

/// `a + b` for primitives: a string on either side concatenates, otherwise both convert to numbers.
fn add(a: Value, b: Value) -> Option<Value> {
  if matches!(a, Value::Str(_)) || matches!(b, Value::Str(_)) {
    return Some(Value::Str(to_str(&a)? + &to_str(&b)?));
  }
  Some(Value::Num(to_num(&a)? + to_num(&b)?))
}

/// JS `ToNumber` for the non-string primitives.
fn to_num(v: &Value) -> Option<f64> {
  match v {
    Value::Undefined => Some(f64::NAN),
    Value::Null => Some(0.0),
    Value::Bool(b) => Some(f64::from(u8::from(*b))),
    Value::Num(n) => Some(*n),
    Value::Str(_) | Value::Arr(_) | Value::Obj(_) => None,
  }
}

fn concat(parts: &[Value]) -> Option<String> {
  let mut out = String::new();
  for p in parts {
    out.push_str(&to_str(p)?);
  }
  Some(out)
}

/// JS `ToString` for the primitives; objects and arrays go to V8.
fn to_str(v: &Value) -> Option<String> {
  Some(match v {
    Value::Undefined => "undefined".into(),
    Value::Null => "null".into(),
    Value::Bool(b) => b.to_string(),
    Value::Num(n) => number(*n)?,
    Value::Str(s) => s.clone(),
    Value::Arr(_) | Value::Obj(_) => return None,
  })
}

/// `Number::toString(10)` for the range where Rust's shortest-digit `Display` prints the same text.
pub fn number(n: f64) -> Option<String> {
  if n.is_nan() {
    return Some("NaN".into());
  }
  if n == 0.0 {
    return Some("0".into());
  }
  if n.is_infinite() {
    return Some(if n > 0.0 { "Infinity" } else { "-Infinity" }.into());
  }
  let a = n.abs();
  (1e-6..1e21).contains(&a).then(|| n.to_string())
}

/// `decodeURIComponent`: None on a malformed escape or invalid UTF-8 (JS throws, Express answers 400).
pub fn decode(s: &str) -> Option<Cow<'_, str>> {
  if !s.contains('%') {
    return Some(Cow::Borrowed(s));
  }
  let b = s.as_bytes();
  let mut out = Vec::with_capacity(b.len());
  let mut i = 0;
  while i < b.len() {
    if b[i] == b'%' {
      let hi = hex(*b.get(i + 1)?)?;
      let lo = hex(*b.get(i + 2)?)?;
      out.push(hi << 4 | lo);
      i += 3;
    } else {
      out.push(b[i]);
      i += 1;
    }
  }
  String::from_utf8(out).ok().map(Cow::Owned)
}

fn hex(b: u8) -> Option<u8> {
  (b as char).to_digit(16).map(|d| d as u8)
}

/// `querystring.parse(raw)[name]`: the string, undefined, or None for what V8 must decide
/// (a repeated key makes an array; a bad escape or a huge query changes the result).
fn query_value(raw: Option<&str>, name: &str) -> Option<Value> {
  let Some(raw) = raw else { return Some(Value::Undefined) };
  let mut found = None;
  for (n, pair) in raw.split('&').enumerate() {
    if n >= MAX_QUERY_PAIRS {
      return None;
    }
    if pair.is_empty() {
      continue; // `a=1&&b=2`: querystring skips an empty segment
    }
    let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
    if unescape(k)? != name {
      continue;
    }
    if found.is_some() {
      return None;
    }
    found = Some(unescape(v)?);
  }
  Some(found.map_or(Value::Undefined, |s| Value::Str(s.into_owned())))
}

/// `querystring.unescape` after `+` becomes a space.
fn unescape(s: &str) -> Option<Cow<'_, str>> {
  if s.contains('+') {
    decode(&s.replace('+', " ")).map(|c| Cow::Owned(c.into_owned()))
  } else {
    decode(s)
  }
}

/// `JSON.stringify(value)` into `out`. None: a top-level undefined (no body) or a number outside the exact range.
pub fn json(v: &Value, out: &mut Vec<u8>) -> Option<()> {
  match v {
    Value::Undefined => return None,
    Value::Null => out.extend_from_slice(b"null"),
    Value::Bool(b) => out.extend_from_slice(if *b { b"true" } else { b"false" }),
    Value::Num(n) if !n.is_finite() => out.extend_from_slice(b"null"),
    Value::Num(n) => out.extend_from_slice(number(*n)?.as_bytes()),
    Value::Str(s) => json_str(s, out),
    Value::Arr(items) => json_arr(items, out)?,
    Value::Obj(fields) => json_obj(fields, out)?,
  }
  Some(())
}

fn json_arr(items: &[Value], out: &mut Vec<u8>) -> Option<()> {
  out.push(b'[');
  for (i, item) in items.iter().enumerate() {
    if i > 0 {
      out.push(b',');
    }
    // An undefined element serializes as null.
    json(if *item == Value::Undefined { &Value::Null } else { item }, out)?;
  }
  out.push(b']');
  Some(())
}

fn json_obj(fields: &[(Box<str>, Value)], out: &mut Vec<u8>) -> Option<()> {
  out.push(b'{');
  let mut first = true;
  for (k, v) in fields.iter().filter(|(_, v)| *v != Value::Undefined) {
    if !first {
      out.push(b',');
    }
    first = false;
    json_str(k, out);
    out.push(b':');
    json(v, out)?;
  }
  out.push(b'}');
  Some(())
}

fn json_str(s: &str, out: &mut Vec<u8>) {
  out.push(b'"');
  for c in s.chars() {
    match c {
      '"' => out.extend_from_slice(b"\\\""),
      '\\' => out.extend_from_slice(b"\\\\"),
      '\u{8}' => out.extend_from_slice(b"\\b"),
      '\u{c}' => out.extend_from_slice(b"\\f"),
      '\n' => out.extend_from_slice(b"\\n"),
      '\r' => out.extend_from_slice(b"\\r"),
      '\t' => out.extend_from_slice(b"\\t"),
      c if c < ' ' => out.extend_from_slice(format!("\\u{:04x}", c as u32).as_bytes()),
      c => out.extend_from_slice(c.encode_utf8(&mut [0; 4]).as_bytes()),
    }
  }
  out.push(b'"');
}

#[cfg(test)]
mod tests {
  use super::*;

  fn body(v: &Value) -> String {
    let mut out = Vec::new();
    json(v, &mut out).unwrap();
    String::from_utf8(out).unwrap()
  }

  #[test]
  fn json_matches_json_stringify() {
    let v = Value::Obj(vec![
      ("a".into(), Value::Str("x\"\\\n\u{1}é😀".into())),
      ("gone".into(), Value::Undefined),
      ("n".into(), Value::Num(-0.0)),
      ("f".into(), Value::Num(3.5)),
      (
        "arr".into(),
        Value::Arr(vec![Value::Undefined, Value::Null, Value::Bool(true)]),
      ),
    ]);
    assert_eq!(
      body(&v),
      r#"{"a":"x\"\\\n\u0001é😀","n":0,"f":3.5,"arr":[null,null,true]}"#
    );
  }

  #[test]
  fn random_is_uniform_in_the_unit_interval() {
    let xs: Vec<f64> = (0..20_000).map(|_| random()).collect();
    assert!(xs.iter().all(|x| (0.0..1.0).contains(x)));
    let mean = xs.iter().sum::<f64>() / xs.len() as f64;
    assert!((mean - 0.5).abs() < 0.02, "mean {mean}");
    let distinct: std::collections::HashSet<u64> = xs.iter().map(|x| x.to_bits()).collect();
    assert!(distinct.len() > 19_990);
  }

  #[test]
  fn numbers_use_js_text_or_deopt() {
    assert_eq!(number(1e20).as_deref(), Some("100000000000000000000"));
    assert_eq!(number(1e21), None);
    assert_eq!(number(1e-7), None);
    assert_eq!(number(0.000001).as_deref(), Some("0.000001"));
    assert_eq!(number(f64::NAN).as_deref(), Some("NaN"));
  }

  #[test]
  fn decode_follows_decode_uri_component() {
    assert_eq!(decode("a%20b%C3%A9").as_deref(), Some("a bé"));
    assert_eq!(decode("%E0%A4%A"), None);
    assert_eq!(decode("%C3"), None);
    assert_eq!(decode("%zz"), None);
  }

  #[test]
  fn query_follows_querystring_parse() {
    let q = |raw, k| query_value(Some(raw), k);
    assert_eq!(q("q=a+b%21&x=1", "q"), Some(Value::Str("a b!".into())));
    assert_eq!(q("x=1", "q"), Some(Value::Undefined));
    assert_eq!(q("q", "q"), Some(Value::Str(String::new())));
    assert_eq!(q("q=a&q=b", "q"), None);
    assert_eq!(q("q=%zz", "q"), None);
    assert_eq!(q("%71=k", "q"), Some(Value::Str("k".into())));
    assert_eq!(query_value(None, "q"), Some(Value::Undefined));
    assert_eq!(q("", ""), Some(Value::Undefined)); // `/p?` and `a=1&&b=2` have no empty key
    assert_eq!(q("a=1&&b=2", ""), Some(Value::Undefined));
    assert_eq!(q("=x", ""), Some(Value::Str("x".into())));
  }

  // RX-25 AC-4 (RX-26 go/no-go input): what one request's IR costs, for the bench's `validate-shape` handler — the
  // most branch-heavy lowered route. Not a gate: a measurement.
  // `cargo test --release --lib dispatch_cost -- --ignored --nocapture`
  #[test]
  #[ignore]
  fn dispatch_cost() {
    const APP: &str = r#"(req, res) => {
      if (req.get('authorization') !== 'Bearer bench') return res.status(401).json({ error: 'unauthorized' })
      const name = req.body.name
      const qty = req.body.qty
      if (name === undefined) return res.status(400).json({ error: 'name is required' })
      if (qty === undefined) return res.status(400).json({ error: 'qty must be 1 to 100' })
      if (qty < 1) return res.status(400).json({ error: 'qty must be 1 to 100' })
      if (qty > 100) return res.status(400).json({ error: 'qty must be 1 to 100' })
      return res.json({ ok: true, name: `item-${name}`, qty: qty, at: Date.now() })
    }"#;
    let program = crate::lower::analyzer::lower_with(APP, &[], true).expect("the bench handler lowers");
    let mut headers = hyper::HeaderMap::new();
    headers.insert(
      hyper::header::AUTHORIZATION,
      hyper::header::HeaderValue::from_static("Bearer bench"),
    );
    let parsed: serde_json::Value = serde_json::from_str(r#"{"name":"widget","qty":3}"#).unwrap();
    let input = Input {
      params: &[],
      query: None,
      headers: &headers,
      body: parsed.as_object(),
    };
    assert!(run(&program, &input).is_some());
    const N: u32 = 2_000_000;
    let start = std::time::Instant::now();
    let hits: u64 = (0..N)
      .map(|_| run(&program, &input).map_or(0, |(_, r)| u64::from(r) + 1))
      .sum();
    let ns = start.elapsed().as_nanos() as f64 / f64::from(N);
    println!(
      "IR dispatch: {} ops, {} replies, {ns:.1} ns per request ({:.2} ns/op), {hits} replies seen",
      program.ops.len(),
      program.replies.len(),
      ns / program.ops.len() as f64,
    );
  }
}
