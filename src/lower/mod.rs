//! RX-25 route lowering (Tier 0b): handlers that `analyzer` proves closure-free and simple run in Rust with no V8
//! call. `Lowered` holds the routes found at `listen()`; `answer` serves a request from them or returns None, and the
//! request then goes to V8 untouched (the pre-commit deopt: nothing was sent, no state changed).
//!
//! A route is lowered only when every earlier layer of the router is a route that cannot match the same request
//! (disjoint method or path pattern). A handler that Express would reach only after some middleware therefore never
//! lowers, so no middleware can observe or change the request in between.
pub mod analyzer;
pub mod ir;
pub mod vm;

use std::{
  borrow::Cow,
  collections::HashMap,
  sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc,
  },
};

use http_body_util::Full;
use hyper::{
  body::Bytes,
  header::HeaderName,
  header::{self, HeaderValue},
  http::request::Parts,
  Method, Response, StatusCode,
};
use napi_derive::napi;

use self::ir::{Program, Reply, Value};

/// Requests a lowered route answered (test and benchmark probe).
pub(crate) static LOWERED_HITS: AtomicU64 = AtomicU64::new(0);
/// Requests that matched a lowered route but went to V8 (input the VM does not model).
pub(crate) static LOWERED_DEOPTS: AtomicU64 = AtomicU64::new(0);

#[napi(catch_unwind)]
pub fn lowered_count() -> i64 {
  LOWERED_HITS.load(Ordering::Relaxed) as i64
}

#[napi(catch_unwind)]
pub fn lowered_deopt_count() -> i64 {
  LOWERED_DEOPTS.load(Ordering::Relaxed) as i64
}

/// One router layer as JS describes it at `listen()`.
#[napi(object)]
pub struct LayerSpec {
  /// The route path when it is a plain string; None for a regexp, an array or a non-route layer.
  pub path: Option<String>,
  /// Lower-case verbs the route handles; `*` for `all`. Empty for a non-route layer (middleware, mounted router).
  pub methods: Vec<String>,
  /// `handler.toString()` when the route has exactly one plain function handler.
  pub source: Option<String>,
  /// True for a native body parser mounted at '/': it may answer 400/413/415 before a later layer runs.
  pub body: Option<bool>,
  /// True when that parser is the JSON one, without which a `req.body` read is not sound.
  pub json: Option<bool>,
  /// RX-30: the `express.validate({ body })` schema of this route, as JSON text, when its first layer is one.
  pub validate: Option<String>,
}

#[napi(object)]
pub struct LowerSpec {
  /// `weak`, `strong` or `off`: the app's `etag` setting, when it is one of Express's own functions.
  pub etag: String,
  pub case_sensitive: bool,
  pub layers: Vec<LayerSpec>,
}

#[derive(Clone, Copy, PartialEq)]
enum Etag {
  Weak,
  Strong,
  Off,
}

#[derive(Clone, PartialEq)]
enum Seg {
  Lit(String),
  Param,
}

/// The lowered routes of one server. Empty (and free to check) when nothing lowered.
#[derive(Default)]
pub struct Lowered {
  /// JS clears it when a setting, param callback or prototype the routes depended on changes after `listen()`.
  pub on: Arc<AtomicBool>,
  etag: Option<Etag>,
  sensitive: bool,
  routes: Vec<Route>,
  tries: Vec<(Method, Trie)>,
  /// Any route reads `req.body`: only then is the body buffered reply phase worth checking.
  needs_body: bool,
}

struct Route {
  program: Program,
  /// RX-30: a body schema the request has to pass before the program runs.
  schema: Option<serde_json::Value>,
}

#[derive(Default)]
struct Trie {
  lit: HashMap<Box<str>, Trie>,
  param: Option<Box<Trie>>,
  route: Option<usize>,
}

/// True when body-parser would run: `type-is`'s `hasBody`, i.e. any `transfer-encoding` or any `content-length`,
/// `0` included (a zero length still goes through the charset and encoding checks, which can answer 415 or 400).
fn may_carry_body(parts: &hyper::http::request::Parts) -> bool {
  let h = &parts.headers;
  h.contains_key(header::TRANSFER_ENCODING) || h.contains_key(header::CONTENT_LENGTH)
}

/// The only verbs a lowered route may use: methods whose request Express reads no body for unless a parser asks.
fn verb(name: &str) -> Option<Method> {
  ["get", "post", "put", "delete", "patch"]
    .contains(&name)
    .then(|| Method::from_bytes(name.to_ascii_uppercase().as_bytes()).ok())?
}

/// `/users/:id` as segments; None for anything path-to-regexp reads differently (splat, optional, regexp chars).
fn pattern(path: &str) -> Option<Vec<Seg>> {
  let rest = path.strip_prefix('/')?;
  let rest = rest.strip_suffix('/').unwrap_or(rest);
  if rest.is_empty() {
    return Some(Vec::new());
  }
  rest
    .split('/')
    .map(|s| match s.strip_prefix(':') {
      Some(name) if is_name(name) => Some(Seg::Param),
      Some(_) => None,
      None if !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"._~-".contains(&b)) => {
        Some(Seg::Lit(s.to_owned()))
      }
      None => None,
    })
    .collect()
}

fn param_names(path: &str) -> Vec<&str> {
  path.split('/').filter_map(|s| s.strip_prefix(':')).collect()
}

fn is_name(s: &str) -> bool {
  s.bytes().next().is_some_and(|b| b.is_ascii_alphabetic() || b == b'_')
    && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

/// True when one path could match both patterns (a literal compares case-insensitively unless the router is case sensitive).
fn overlaps(a: &[Seg], b: &[Seg], sensitive: bool) -> bool {
  a.len() == b.len()
    && a.iter().zip(b).all(|pair| match pair {
      (Seg::Lit(x), Seg::Lit(y)) => {
        if sensitive {
          x == y
        } else {
          x.eq_ignore_ascii_case(y)
        }
      }
      _ => true,
    })
}

/// What an earlier layer can match: `None` pattern = any path.
struct Earlier {
  methods: Vec<Method>,
  any_method: bool,
  pattern: Option<Vec<Seg>>,
}

impl Earlier {
  fn from(layer: &LayerSpec) -> Option<Self> {
    // A non-route layer (middleware, mounted router) runs for every method and path it matches: opaque.
    if layer.methods.is_empty() {
      return None;
    }
    let any_method = layer.methods.iter().any(|m| m == "*");
    let mut methods: Vec<Method> = layer
      .methods
      .iter()
      .filter_map(|m| Method::from_bytes(m.to_ascii_uppercase().as_bytes()).ok())
      .collect();
    if layer.methods.iter().any(|m| m == "get") {
      methods.push(Method::HEAD); // Express answers HEAD from a GET route
    }
    Some(Self {
      methods,
      any_method,
      pattern: layer.path.as_deref().and_then(pattern),
    })
  }

  fn hits(&self, method: &Method, route: &[Seg], sensitive: bool) -> bool {
    (self.any_method || self.methods.contains(method))
      && self.pattern.as_ref().is_none_or(|p| overlaps(p, route, sensitive))
  }
}

impl Lowered {
  /// Builds the table from the router's layers in order. Returns how many routes lowered.
  pub fn build(spec: &LowerSpec, on: Arc<AtomicBool>) -> Self {
    let etag = match spec.etag.as_str() {
      "weak" => Some(Etag::Weak),
      "strong" => Some(Etag::Strong),
      "off" => Some(Etag::Off),
      _ => None,
    };
    let mut table = Self {
      on,
      etag,
      sensitive: spec.case_sensitive,
      ..Self::default()
    };
    if etag.is_none() {
      return table;
    }
    // ponytail: O(layers^2) overlap scan (about a millisecond at 1,000 routes); index by first segment if apps grow past 10,000.
    let mut earlier: Vec<Earlier> = Vec::new();
    let (mut body, mut json) = (false, false);
    for layer in &spec.layers {
      if layer.body == Some(true) {
        // The parser answers 400/413/415 on its own, so a later route may only answer a request with no body.
        body = true;
        json |= layer.json == Some(true);
        continue;
      }
      let Some(prior) = Earlier::from(layer) else {
        break; // an opaque layer could answer or change any later request
      };
      table.try_lower(layer, &earlier, body, json);
      earlier.push(prior);
    }
    table.needs_body = table.routes.iter().any(|route| route.program.needs_body);
    table
  }

  fn try_lower(&mut self, layer: &LayerSpec, earlier: &[Earlier], after_body: bool, json: bool) {
    let (Some(path), Some(source), [only]) = (&layer.path, &layer.source, &layer.methods[..]) else {
      return;
    };
    let Some(method) = verb(only) else { return };
    let Some(segs) = pattern(path) else { return };
    if earlier.iter().any(|e| e.hits(&method, &segs, self.sensitive)) {
      return;
    }
    let names = param_names(path);
    if names.iter().enumerate().any(|(i, n)| names[..i].contains(n)) {
      return;
    }
    let Ok(mut program) = analyzer::lower_with(source, &names, json) else {
      return;
    };
    let schema = match (&layer.validate, json) {
      // Without the JSON parser before the route, Express's `req.body` is not the parsed body: keep it in V8.
      (Some(_), false) => return,
      (Some(text), true) => match crate::native::validate::compile(text) {
        Ok(schema) => Some(schema),
        Err(_) => return, // `lib/native.js` already threw at validate(): stay in V8 rather than guess
      },
      (None, _) => None,
    };
    if schema.is_some() {
      program.needs_body = true; // the body is what gets checked: answer only once it is buffered
    }
    program.after_body = after_body;
    self.routes.push(Route { program, schema });
    let idx = self.routes.len() - 1;
    let pos = match self.tries.iter().position(|(m, _)| *m == method) {
      Some(p) => p,
      None => {
        self.tries.push((method, Trie::default()));
        self.tries.len() - 1
      }
    };
    self.tries[pos].1.insert(&segs, self.sensitive, idx);
  }

  pub fn len(&self) -> usize {
    self.routes.len()
  }

  /// A finished reply for this request, or None (V8 serves it).
  pub fn answer(&self, parts: &Parts, powered_by: bool) -> Option<Response<Full<Bytes>>> {
    if self.routes.is_empty() || !self.on.load(Ordering::Relaxed) {
      return None;
    }
    let trie = &self.tries.iter().find(|(m, _)| *m == parts.method)?.1;
    if !plain_request(parts) {
      return None;
    }
    let (idx, raw) = trie.find(parts.uri.path(), self.sensitive)?;
    // A handler that reads `req.body` is answered in `answer_body`, once the body has been buffered.
    if self.routes[idx].program.needs_body {
      return None;
    }
    // A body the parser could reject has to reach V8, which owns body-parser's 400/413.
    if self.routes[idx].program.after_body && may_carry_body(parts) {
      LOWERED_DEOPTS.fetch_add(1, Ordering::Relaxed);
      return None;
    }
    let reply = self.run(idx, &raw, parts, None);
    match &reply {
      Some(_) => LOWERED_HITS.fetch_add(1, Ordering::Relaxed),
      None => LOWERED_DEOPTS.fetch_add(1, Ordering::Relaxed),
    };
    let (reply, body) = reply?;
    Some(self.respond(reply, body, powered_by))
  }

  /// Answers a handler that reads `req.body`, after the JSON parser buffered the body. A body the parser rejects,
  /// or one that is not a JSON object, stays with V8 so its 400 and its view of `req.body` stay exact.
  pub fn answer_body(&self, parts: &Parts, buffered: &[u8], powered_by: bool) -> Option<Response<Full<Bytes>>> {
    if !self.needs_body || !self.on.load(Ordering::Relaxed) || !plain_target(parts) {
      return None;
    }
    let trie = &self.tries.iter().find(|(m, _)| *m == parts.method)?.1;
    let (idx, raw) = trie.find(parts.uri.path(), self.sensitive)?;
    if !self.routes[idx].program.needs_body || !json_utf8(parts) {
      return None;
    }
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(buffered) else {
      LOWERED_DEOPTS.fetch_add(1, Ordering::Relaxed);
      return None;
    };
    let Some(body) = value.as_object() else {
      LOWERED_DEOPTS.fetch_add(1, Ordering::Relaxed);
      return None;
    };
    // RX-30: an invalid body is answered here, before any JS runs; a valid one falls through to the handler.
    if let Some(schema) = &self.routes[idx].schema {
      if let Some(failure) = crate::native::validate::check(schema, &value) {
        LOWERED_HITS.fetch_add(1, Ordering::Relaxed);
        return Some(self.respond(&BAD_REQUEST, failure.body(), powered_by));
      }
    }
    let reply = self.run(idx, &raw, parts, Some(body));
    match &reply {
      Some(_) => LOWERED_HITS.fetch_add(1, Ordering::Relaxed),
      None => LOWERED_DEOPTS.fetch_add(1, Ordering::Relaxed),
    };
    let (reply, body) = reply?;
    Some(self.respond(reply, body, powered_by))
  }

  fn run(
    &self,
    idx: usize,
    raw: &[&str],
    parts: &Parts,
    body: Option<&serde_json::Map<String, serde_json::Value>>,
  ) -> Option<(&Reply, Vec<u8>)> {
    let program = &self.routes[idx].program;
    // Express decodes every param before the handler runs, used or not: a bad escape is its 400.
    let params: Vec<Cow<str>> = raw.iter().map(|p| vm::decode(p)).collect::<Option<_>>()?;
    let query = parts.uri.query();
    if query.is_some_and(|q| !q.bytes().all(|b| (0x21..=0x7e).contains(&b) && b != b'#')) {
      return None;
    }
    let (value, n) = vm::run(
      program,
      &vm::Input {
        params: &params,
        query,
        headers: &parts.headers,
        body,
      },
    )?;
    let reply = program.replies.get(n as usize)?;
    let mut body = Vec::with_capacity(128);
    if reply.json {
      vm::json(&value, &mut body)?;
    } else {
      let Value::Str(s) = value else { return None };
      body.extend_from_slice(s.as_bytes());
    }
    Some((reply, body))
  }

  fn respond(&self, reply: &Reply, body: Vec<u8>, powered_by: bool) -> Response<Full<Bytes>> {
    let mut res = Response::new(Full::new(Bytes::new()));
    *res.status_mut() = StatusCode::from_u16(reply.status).unwrap_or(StatusCode::OK);
    let h = res.headers_mut();
    for (name, value) in &reply.headers {
      if let (Ok(name), Ok(value)) = (HeaderName::from_bytes(name.as_bytes()), HeaderValue::from_str(value)) {
        h.insert(name, value);
      }
    }
    if powered_by {
      h.insert("x-powered-by", HeaderValue::from_static("Express"));
    }
    let content_type = match &reply.content_type {
      Some(t) => t.clone(),
      None if reply.json => HeaderValue::from_static("application/json; charset=utf-8"),
      None => HeaderValue::from_static("text/html; charset=utf-8"),
    };
    h.insert(header::CONTENT_TYPE, content_type);
    h.insert(header::CONTENT_LENGTH, HeaderValue::from(body.len()));
    if let Some(tag) = self.etag.and_then(|e| etag(&body, e)) {
      if let Ok(v) = HeaderValue::from_str(&tag) {
        h.insert(header::ETAG, v);
      }
    }
    *res.body_mut() = Full::new(Bytes::from(body));
    res
  }
}

/// The reply `express.validate` answers: an invalid body, before any handler runs.
static BAD_REQUEST: Reply = Reply {
  status: 400,
  json: true,
  headers: Vec::new(),
  content_type: None,
};

/// A request whose reply Express computes from the path and query alone: an origin-form target made of bytes that
/// `parseurl` leaves as they are, no body, no conditional headers (`req.fresh` would turn the reply into a 304).
/// The parser that buffered this body is the JSON one reading UTF-8: `application/json` with no charset or a
/// UTF-8 one. Any other charset gets body-parser's 415, and another parser gives `req.body` a different view.
fn json_utf8(parts: &Parts) -> bool {
  let Some(ctype) = parts.headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()) else {
    return false;
  };
  let mut params = ctype.split(';');
  if !params
    .next()
    .unwrap_or("")
    .trim()
    .eq_ignore_ascii_case("application/json")
  {
    return false;
  }
  params.all(|param| {
    let mut pair = param.splitn(2, '=');
    let key = pair.next().unwrap_or("").trim();
    let value = pair.next().unwrap_or("").trim().trim_matches('"');
    key.eq_ignore_ascii_case("charset") && value.eq_ignore_ascii_case("utf-8")
  })
}

/// The request head the IR reads the way Express does: no conditional header (the lowered reply has no 304 path)
/// and nothing that changes how the path or the method is read.
fn plain_target(parts: &Parts) -> bool {
  let safe = |b: &u8| b.is_ascii_alphanumeric() || b"/._~-%:@,;=+!$&*()'".contains(b);
  let h = &parts.headers;
  (parts.uri.authority().is_none() || parts.version == hyper::Version::HTTP_2)
    && parts.uri.path().starts_with('/')
    && parts.uri.path().bytes().all(|b| safe(&b))
    && !parts.uri.path().contains("//")
    && !h.contains_key(header::IF_NONE_MATCH)
    && !h.contains_key(header::IF_MODIFIED_SINCE)
    && !h.contains_key(header::TRANSFER_ENCODING)
}

/// The early path also needs a request that certainly carries no body.
fn plain_request(parts: &Parts) -> bool {
  plain_target(parts) && parts.headers.get(header::CONTENT_LENGTH).is_none_or(|v| v == "0")
}

impl Trie {
  fn insert(&mut self, segs: &[Seg], sensitive: bool, route: usize) {
    let mut node = self;
    for seg in segs {
      node = match seg {
        Seg::Param => node.param.get_or_insert_with(Default::default),
        Seg::Lit(s) => {
          let key = if sensitive { s.clone() } else { s.to_ascii_lowercase() };
          node.lit.entry(key.into()).or_default()
        }
      };
    }
    node.route = Some(route);
  }

  /// The route for `path` and its raw param segments, in pattern order. A trailing slash is allowed once.
  fn find<'p>(&self, path: &'p str, sensitive: bool) -> Option<(usize, Vec<&'p str>)> {
    let rest = path.strip_prefix('/')?;
    let rest = rest.strip_suffix('/').unwrap_or(rest);
    let mut params = Vec::new();
    let route = if rest.is_empty() {
      self.route
    } else {
      self.walk(rest, sensitive, &mut params)
    }?;
    Some((route, params))
  }

  fn walk<'p>(&self, rest: &'p str, sensitive: bool, params: &mut Vec<&'p str>) -> Option<usize> {
    let (seg, tail) = rest.split_once('/').map_or((rest, None), |(s, t)| (s, Some(t)));
    let finish = |n: &Trie, params: &mut Vec<&'p str>| match tail {
      Some(t) => n.walk(t, sensitive, params),
      None => n.route,
    };
    let lit = if sensitive || !seg.bytes().any(|b| b.is_ascii_uppercase()) {
      self.lit.get(seg)
    } else {
      self.lit.get(seg.to_ascii_lowercase().as_str())
    };
    if let Some(found) = lit.and_then(|n| finish(n, params)) {
      return Some(found);
    }
    let next = self.param.as_deref()?;
    params.push(seg);
    let found = finish(next, params);
    if found.is_none() {
      params.pop();
    }
    found
  }
}

/// `etag` package output for `body` (see `crate::etag`).
fn etag(body: &[u8], mode: Etag) -> Option<String> {
  match mode {
    Etag::Weak => Some(crate::etag::etag(body, true)),
    Etag::Strong => Some(crate::etag::etag(body, false)),
    Etag::Off => None,
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  fn layer(path: &str, methods: &[&str], source: Option<&str>) -> LayerSpec {
    LayerSpec {
      path: Some(path.into()),
      methods: methods.iter().map(|m| (*m).into()).collect(),
      source: source.map(Into::into),
      body: None,
      json: None,
      validate: None,
    }
  }

  const H: &str = "(req, res) => res.json({ id: req.params.id })";

  fn table(layers: Vec<LayerSpec>) -> Lowered {
    let spec = LowerSpec {
      etag: "weak".into(),
      case_sensitive: false,
      layers,
    };
    Lowered::build(&spec, Arc::new(AtomicBool::new(true)))
  }

  #[test]
  fn etag_matches_the_etag_package() {
    // Node: crypto.hash('sha1', '{"id":"7"}', 'base64').slice(0, 27)
    assert_eq!(etag(b"", Etag::Strong).unwrap(), "\"0-2jmj7l5rSw0yVb/vlWAYkK/YBwk\"");
    assert_eq!(etag(b"", Etag::Weak).unwrap(), "W/\"0-2jmj7l5rSw0yVb/vlWAYkK/YBwk\"");
  }

  #[test]
  fn only_routes_no_earlier_layer_can_reach_lower() {
    let t = table(vec![
      layer("/a/:id", &["get"], Some(H)),
      layer("/b/:id", &["get"], Some(H)),
      layer("/a/x", &["get"], Some(H)),    // an earlier route matches /a/x first
      layer("/a/:id", &["post"], Some(H)), // other method: free
      layer("/c/:id", &["get"], Some("(req, res) => res.json({ n: counter })")), // free variable
    ]);
    assert_eq!(t.len(), 3);
  }

  #[test]
  fn an_opaque_layer_blocks_every_route_after_it() {
    let middleware = LayerSpec {
      path: None,
      methods: vec![],
      source: None,
      body: None,
      json: None,
      validate: None,
    };
    let t = table(vec![
      layer("/a/:id", &["get"], Some(H)),
      middleware,
      layer("/b/:id", &["get"], Some(H)),
    ]);
    assert_eq!(t.len(), 1);
  }

  #[test]
  fn a_body_layer_is_transparent_but_marks_the_routes_after_it() {
    let json = LayerSpec {
      path: None,
      methods: vec![],
      source: None,
      body: Some(true),
      json: Some(true),
      validate: None,
    };
    let t = table(vec![
      layer("/a/:id", &["get"], Some(H)),
      json,
      layer("/b/:id", &["get"], Some(H)),
    ]);
    assert_eq!(t.len(), 2, "express.json() does not block a later route");
    assert!(!t.routes[0].program.after_body);
    assert!(
      t.routes[1].program.after_body,
      "the later route must defer a body to V8"
    );
  }

  // RX-25 AC-4 (RX-26 go/no-go input): what one request costs in the lowered path — body parse, IR, JSON, headers,
  // ETag — measured in the same release build as `lower::vm::tests::dispatch_cost`, so the two divide.
  // `cargo test --release --lib answer_body -- --ignored --nocapture`
  #[test]
  #[ignore]
  fn answer_body_cost() {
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
    let json = LayerSpec {
      path: None,
      methods: vec![],
      source: None,
      body: Some(true),
      json: Some(true),
      validate: None,
    };
    let t = table(vec![json, layer("/validate", &["post"], Some(APP))]);
    assert_eq!(t.len(), 1, "the bench route lowers");
    let buffered = br#"{"name":"widget","qty":3}"#;
    let request = hyper::Request::builder()
      .method("POST")
      .uri("/validate")
      .header("content-type", "application/json")
      .header("authorization", "Bearer bench")
      .header("content-length", buffered.len())
      .body(())
      .unwrap();
    let (parts, ()) = request.into_parts();
    assert!(t.answer_body(&parts, buffered, true).is_some());
    const N: u32 = 1_000_000;
    let start = std::time::Instant::now();
    let hits = (0..N)
      .filter(|_| t.answer_body(&parts, buffered, true).is_some())
      .count();
    let ns = start.elapsed().as_nanos() as f64 / f64::from(N);
    println!("lowered handler: {ns:.1} ns per request, {hits} answers");
  }

  #[test]
  fn paths_match_like_express() {
    let t = table(vec![layer("/users/:id", &["get"], Some(H))]);
    let trie = &t.tries[0].1;
    assert_eq!(trie.find("/users/42", false).unwrap().1, ["42"]);
    assert_eq!(trie.find("/USERS/42/", false).unwrap().1, ["42"]);
    assert!(trie.find("/users", false).is_none());
    assert!(trie.find("/users/42/x", false).is_none());
    assert!(trie.find("/users/", false).is_none());
  }
}
