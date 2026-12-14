//! Static analysis of a handler's source (RX-25). `lower` accepts only the subset whose every effect it can
//! reproduce exactly; anything else is `Err(reason)` and the route stays on V8 with no runtime cost.
//!
//! Accepted handler shape: `(req, res) => ...` or `function (req, res) { ... }`, sync, two plain identifier
//! params, `const` locals at the top level, `if`/`else` over comparisons, and a `res.json(E)` / `res.send(E)`
//! (optionally `res.status(N).` first) as the last statement of every path, either as the arrow body or as a
//! `return` / expression statement. Every reply must carry the same status and the same `json`/`send` kind,
//! because the reply shape lives on the `Program`. `E` is built from literals, template literals, `+`, array and
//! object literals, `req.params.x`, `req.query.x`, locals, `Date.now()` and strict comparisons. Any other
//! identifier (a closure variable, a global, `this`, `arguments`) is a free variable and rejects the handler.
pub(crate) mod json;

use hyper::header::{HeaderName, HeaderValue};
use oxc_allocator::Allocator;
use oxc_ast::ast::{
  Argument, ArrayExpressionElement, ArrowFunctionBody, BinaryOperator, BindingPattern, CallExpression, Expression,
  FormalParameters, FunctionBody, IfStatement, MemberExpression, ObjectPropertyKind, PropertyKey, Statement,
  UnaryOperator, VariableDeclarationKind,
};
use oxc_parser::{ParseOptions, Parser};
use oxc_span::SourceType;

use super::{
  ir::{Op, Program, Value},
  vm,
};

pub type Reject = &'static str;

/// Target of a jump whose destination is patched in `Compiler::finish`.
const END: u32 = u32::MAX;
type Res<T = ()> = Result<T, Reject>;

/// Compiles `src` (the text of `handler.toString()`), for a route whose pattern names `route_params`. Test-only:
/// the server always knows whether a body parser runs first.
#[cfg(test)]
pub fn lower(src: &str, route_params: &[&str]) -> Res<Program> {
  lower_with(src, route_params, false)
}

/// `body`: a JSON body parser runs before this handler, so `req.body` reads are sound.
pub fn lower_with(src: &str, route_params: &[&str], body: bool) -> Res<Program> {
  let allocator = Allocator::default();
  let text = format!("(\n{src}\n)");
  let options = ParseOptions {
    preserve_parens: false,
    ..ParseOptions::default()
  };
  let parsed = Parser::new(&allocator, &text, SourceType::script())
    .with_options(options)
    .parse();
  if parsed.diagnostics.has_errors() {
    return Err("does not parse as a function expression");
  }
  let [Statement::ExpressionStatement(stmt)] = &parsed.program.body[..] else {
    return Err("not a single function expression");
  };
  let mut c = Compiler::new(route_params);
  c.body = body;
  match &stmt.expression {
    Expression::ArrowFunctionExpression(f) if !f.r#async => {
      c.bind_params(&f.params)?;
      match &f.body {
        ArrowFunctionBody::FunctionBody(b) => c.block_body(b)?,
        other => c.respond(other.as_expression().ok_or("arrow body")?)?,
      }
    }
    Expression::FunctionExpression(f) if !f.r#async && !f.generator => {
      // The function's own name is a binding inside it too: `function Date(req, res)` would shadow the global.
      if f.id.as_ref().is_some_and(|id| reserved(id.name.as_str())) {
        return Err("function named like a global the IR reads");
      }
      c.bind_params(&f.params)?;
      c.block_body(f.body.as_deref().ok_or("function without body")?)?;
    }
    _ => return Err("not a plain synchronous function"),
  }
  c.finish()
}

struct Compiler<'r> {
  route_params: &'r [&'r str],
  json_get: bool,
  json_cookies: bool,
  req: String,
  res: String,
  locals: Vec<String>,
  ops: Vec<Op>,
  /// The reply, once the final `res.json` / `res.send` call is compiled.
  reply: Option<Reply>,
  /// Set when a `req.body` read compiles: the reply needs the buffered body, so it cannot answer early.
  needs_body: bool,
  /// A JSON body parser runs before this handler, so `req.body` reads are sound.
  body: bool,
}

impl<'r> Compiler<'r> {
  fn new(route_params: &'r [&'r str]) -> Self {
    Self {
      route_params,
      json_get: false,
      json_cookies: false,
      req: String::new(),
      res: String::new(),
      locals: Vec::new(),
      ops: Vec::new(),
      reply: None,
      needs_body: false,
      body: false,
    }
  }

  fn finish(mut self) -> Res<Program> {
    let (status, json, headers, content_type) = self.reply.take().ok_or("no res.json or res.send reply")?;
    // A reply ends its path: the value is on the stack and the rest of the program is skipped. The target is
    // only known once every branch is compiled, so the sentinel is patched here.
    let end = self.ops.len() as u32;
    for op in &mut self.ops {
      if matches!(op, Op::Jump(END)) {
        *op = Op::Jump(end);
      }
    }
    Ok(Program {
      ops: self.ops,
      locals: self.locals.len() as u8,
      status,
      json,
      needs_body: self.needs_body,
      after_body: false,
      headers,
      content_type,
    })
  }

  fn bind_params(&mut self, params: &FormalParameters) -> Res {
    let [req, res] = &params.items[..] else {
      return Err("handler does not take exactly (req, res)");
    };
    if params.rest.is_some() || req.initializer.is_some() || res.initializer.is_some() {
      return Err("default or rest parameter");
    }
    let (BindingPattern::BindingIdentifier(req), BindingPattern::BindingIdentifier(res)) = (&req.pattern, &res.pattern)
    else {
      return Err("destructured parameter");
    };
    if req.name == res.name || [&req.name, &res.name].iter().any(|n| reserved(n.as_str())) {
      return Err("duplicate or reserved parameter name");
    }
    self.req = req.name.to_string();
    self.res = res.name.to_string();
    Ok(())
  }

  fn block_body(&mut self, body: &FunctionBody) -> Res {
    if body.statements.is_empty() {
      return Err("empty body");
    }
    let mut replied = false;
    for stmt in &body.statements {
      if replied {
        return Err("statement after the reply");
      }
      replied = self.statement(stmt, true)?;
    }
    Ok(())
  }

  /// Compiles one statement and says whether it replied on every path. `top` marks the function body,
  /// the only place a `const` may appear: a flat local slot would leak out of a branch.
  fn statement(&mut self, stmt: &Statement, top: bool) -> Res<bool> {
    match stmt {
      Statement::VariableDeclaration(_) => {
        if !top {
          return Err("declaration inside a branch");
        }
        self.declaration(stmt)?;
        Ok(false)
      }
      Statement::ReturnStatement(r) => {
        self.respond(r.argument.as_ref().ok_or("bare return")?)?;
        Ok(true)
      }
      Statement::ExpressionStatement(e) => {
        self.respond(&e.expression)?;
        Ok(true)
      }
      Statement::IfStatement(i) => self.if_statement(i),
      _ => Err("unsupported statement"),
    }
  }

  fn branch(&mut self, stmt: &Statement) -> Res<bool> {
    let Statement::BlockStatement(block) = stmt else {
      return self.statement(stmt, false);
    };
    let mut replied = false;
    for inner in &block.body {
      if replied {
        return Err("statement after the reply");
      }
      replied = self.statement(inner, false)?;
    }
    Ok(replied)
  }

  /// `if (cond) A [else B]`: both branches are compiled in place and jumped over. A path that reaches the
  /// end of the program without a value deopts in the VM, so a branch that does not reply is safe, just slower.
  fn if_statement(&mut self, i: &IfStatement) -> Res<bool> {
    self.expr(&i.test)?;
    let to_else = self.ops.len();
    self.ops.push(Op::JumpIfFalse(0));
    let then_replied = self.branch(&i.consequent)?;
    let to_end = self.ops.len();
    self.ops.push(Op::Jump(0));
    let else_at = self.ops.len() as u32;
    let else_replied = match &i.alternate {
      Some(alternate) => self.branch(alternate)?,
      None => false,
    };
    let end = self.ops.len() as u32;
    self.ops[to_else] = Op::JumpIfFalse(else_at);
    self.ops[to_end] = Op::Jump(end);
    Ok(then_replied && else_replied)
  }

  fn declaration(&mut self, stmt: &Statement) -> Res {
    let Statement::VariableDeclaration(decl) = stmt else {
      return Err("unsupported statement before the reply");
    };
    if decl.kind != VariableDeclarationKind::Const {
      return Err("only const declarations");
    }
    for d in &decl.declarations {
      let BindingPattern::BindingIdentifier(id) = &d.id else {
        return Err("destructuring declaration");
      };
      let init = d.init.as_ref().ok_or("const without value")?;
      self.expr(init)?; // before the name exists: `const a = a` stays a free variable
      self.declare(id.name.as_str())?;
    }
    Ok(())
  }

  fn declare(&mut self, name: &str) -> Res {
    let taken = name == self.req || name == self.res || self.locals.iter().any(|l| l == name);
    if taken || reserved(name) || self.locals.len() >= 200 {
      return Err("local name clashes or too many locals");
    }
    self.ops.push(Op::Store(self.locals.len() as u8));
    self.locals.push(name.to_owned());
    Ok(())
  }

  /// `res.json(E)`, `res.send(E)`, each optionally behind `res.status(N)`.
  fn respond(&mut self, e: &Expression) -> Res {
    let Expression::CallExpression(call) = e else {
      return Err("reply is not a call");
    };
    let (object, method) = static_member(&call.callee).ok_or("reply is not res.json or res.send")?;
    let json = match method {
      "json" => true,
      "send" => false,
      _ => return Err("reply is not res.json or res.send"),
    };
    let (base, status, setters, mime) = reply_chain(object)?;
    if !self.is_ident(base, &self.res) {
      return Err("reply is not on res");
    }
    let status = status.unwrap_or(200);
    // Collected from the reply inward, so replay them in call order: the last `res.set` on a name wins.
    let headers = setters
      .into_iter()
      .rev()
      .map(|(n, v)| reply_header(n, v))
      .collect::<Res<Vec<_>>>()?;
    let reply = (status, json, headers, mime);
    let [arg] = &call.arguments[..] else {
      return Err("reply takes one argument");
    };
    self.expr(arg_expression(arg)?)?;
    // Leave the path here: a later statement belongs to the paths that did not reply.
    self.ops.push(Op::Jump(END));
    // One `Program` carries one reply shape, so every path has to agree on status, kind and headers: Express sends
    // a `res.set` header only on the path that called it.
    match &self.reply {
      Some(previous) if *previous != reply => return Err("replies differ in status, kind or headers"),
      _ => self.reply = Some(reply),
    }
    Ok(())
  }

  /// `req.headers.<name>` and `req.get('<name>')`, both case-insensitive as Node's lowercased header names are.
  fn header(&mut self, name: &str, fold: bool) -> Res {
    let lower = name.to_ascii_lowercase();
    // Node hands `set-cookie` to JS as an array, and the VM has no header arrays.
    if lower == "set-cookie" {
      return Err("set-cookie is an array");
    }
    if proto_name(&lower) {
      return Err("req.get reads a prototype property");
    }
    // Express reads `headers.referrer || headers.referer` for either spelling, but only in `req.get`.
    let (primary, fallback) = if fold && (lower == "referer" || lower == "referrer") {
      ("referrer", Some("referer"))
    } else {
      (lower.as_str(), None)
    };
    let parse = |n: &str| HeaderName::from_bytes(n.as_bytes()).map_err(|_| "header name is not valid");
    self.ops.push(Op::Header {
      name: parse(primary)?,
      fallback: fallback.map(parse).transpose()?,
      // A miss on the primary means falsy in `||`, so an empty value falls through.
      empty_is_miss: fold,
    });
    Ok(())
  }
}

/// One `res.set('<name>', '<value>')` pair, lower-cased, unless the reply writer owns the name.
fn reply_header(name: &str, value: &str) -> Res<(Box<str>, Box<str>)> {
  let lower = name.to_ascii_lowercase();
  // The reply writer computes these four, and `res.set` on them also has mime/charset rules the IR does not
  // model. The rest are framing and hop-by-hop names hyper owns: a `transfer-encoding` next to the computed
  // `content-length` leaves the reply unframed, and the connection would send no bytes at all.
  if matches!(
    lower.as_str(),
    "content-type"
      | "content-length"
      | "etag"
      | "x-powered-by"
      | "transfer-encoding"
      | "connection"
      | "keep-alive"
      | "upgrade"
      | "te"
      | "trailer"
  ) {
    return Err("reply header is owned by the framework");
  }
  HeaderName::from_bytes(lower.as_bytes()).map_err(|_| "header name is not valid")?;
  if HeaderValue::from_str(value).is_err() {
    return Err("header value is not valid");
  }
  Ok((lower.into(), value.into()))
}

/// The `content-type` Express sends for `res.type('<literal>')` before `res.json`/`res.send`. `res.type` maps a
/// bare extension through `mime-types`, and sending a string body rewrites the charset to `utf-8` through
/// `content-type`'s parse/format, which lower-cases the type. So every bare `type/subtype` ends as
/// `<lowercase>; charset=utf-8`. Parameters, and extensions outside this table, stay in V8. `lib/lower.js`
/// (`MIME_TABLE`) turns lowering off at `listen()` when `mime-types` no longer gives these answers.
fn content_type(literal: &str) -> Res<HeaderValue> {
  let token = |s: &str| {
    !s.is_empty()
      && s
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+.^_`|~-".contains(&b))
  };
  let mime = match literal.split_once('/') {
    Some((kind, sub)) if token(kind) && token(sub) => literal.to_ascii_lowercase(),
    Some(_) => return Err("res.type is not a bare type/subtype"),
    None => match literal {
      "json" => "application/json",
      "html" | "htm" => "text/html",
      "txt" | "text" => "text/plain",
      "xml" => "application/xml",
      "js" => "text/javascript",
      "css" => "text/css",
      "csv" => "text/csv",
      _ => return Err("res.type extension is not in the lowering table"),
    }
    .to_owned(),
  };
  HeaderValue::from_str(&format!("{mime}; charset=utf-8")).map_err(|_| "res.type is not a header value")
}

impl Compiler<'_> {
  fn is_ident(&self, e: &Expression, name: &str) -> bool {
    matches!(e, Expression::Identifier(i) if i.name == name)
  }

  fn expr(&mut self, e: &Expression) -> Res {
    match e {
      Expression::BooleanLiteral(b) => self.ops.push(Op::Const(Value::Bool(b.value))),
      Expression::NullLiteral(_) => self.ops.push(Op::Const(Value::Null)),
      Expression::NumericLiteral(n) => self.number(n.value)?,
      Expression::UnaryExpression(u) if u.operator == UnaryOperator::UnaryNegation => match &u.argument {
        Expression::NumericLiteral(n) => self.number(-n.value)?,
        _ => return Err("unsupported unary expression"),
      },
      Expression::StringLiteral(s) => self.string(plain(s.lone_surrogates, s.value.as_str()))?,
      Expression::TemplateLiteral(t) => self.template(t)?,
      Expression::Identifier(i) => self.identifier(i.name.as_str())?,
      Expression::BinaryExpression(b) if b.operator == BinaryOperator::Addition => {
        self.expr(&b.left)?;
        self.expr(&b.right)?;
        self.ops.push(Op::Add);
      }
      Expression::BinaryExpression(b) => {
        let op = match b.operator {
          BinaryOperator::StrictEquality => Op::Eq,
          BinaryOperator::StrictInequality => Op::Ne,
          BinaryOperator::LessThan => Op::Lt,
          BinaryOperator::LessEqualThan => Op::Le,
          BinaryOperator::GreaterThan => Op::Gt,
          BinaryOperator::GreaterEqualThan => Op::Ge,
          _ => return Err("unsupported binary operator"),
        };
        self.expr(&b.left)?;
        self.expr(&b.right)?;
        self.ops.push(op);
      }
      Expression::ObjectExpression(o) => self.object(&o.properties)?,
      Expression::ArrayExpression(a) => self.array(&a.elements)?,
      Expression::CallExpression(c) => self.call(c)?,
      _ if e.as_member_expression().is_some() => self.request_field(e)?,
      _ => return Err("unsupported expression"),
    }
    Ok(())
  }

  fn number(&mut self, n: f64) -> Res {
    vm::number(n).ok_or("number literal outside the exact text range")?;
    self.ops.push(Op::Const(Value::Num(n)));
    Ok(())
  }

  fn string(&mut self, s: Option<&str>) -> Res {
    self.ops.push(Op::Const(Value::Str(
      s.ok_or("string with a lone surrogate")?.to_owned(),
    )));
    Ok(())
  }

  fn template(&mut self, t: &oxc_ast::ast::TemplateLiteral) -> Res {
    let mut parts = 0usize;
    for (i, quasi) in t.quasis.iter().enumerate() {
      if quasi.lone_surrogates {
        return Err("template text with a lone surrogate");
      }
      let text = quasi.value.cooked.ok_or("template text")?.as_str();
      if !text.is_empty() {
        self.string(Some(text))?;
        parts += 1;
      }
      if let Some(e) = t.expressions.get(i) {
        self.expr(e)?;
        parts += 1;
      }
    }
    self
      .ops
      .push(Op::Concat(u8::try_from(parts).map_err(|_| "template too long")?));
    Ok(())
  }

  fn identifier(&mut self, name: &str) -> Res {
    if name == "undefined" {
      self.ops.push(Op::Const(Value::Undefined));
    } else if let Some(slot) = self.locals.iter().position(|l| l == name) {
      self.ops.push(Op::Load(slot as u8));
    } else {
      return Err("free variable");
    }
    Ok(())
  }

  fn object(&mut self, props: &[ObjectPropertyKind]) -> Res {
    let mut keys: Vec<Box<str>> = Vec::with_capacity(props.len());
    for p in props {
      let ObjectPropertyKind::ObjectProperty(p) = p else {
        return Err("method, getter or spread in an object literal");
      };
      let key = match &p.key {
        PropertyKey::StaticIdentifier(k) => k.name.as_str(),
        PropertyKey::StringLiteral(k) => {
          plain(k.lone_surrogates, k.value.as_str()).ok_or("key with a lone surrogate")?
        }
        _ => return Err("computed or numeric object key"),
      };
      // Integer-like keys reorder in JSON.stringify; __proto__ changes the prototype; a repeat keeps its first slot.
      if key == "__proto__" || key.bytes().all(|b| b.is_ascii_digit()) || keys.iter().any(|k| &**k == key) {
        return Err("object key the IR does not model");
      }
      self.expr(&p.value)?;
      keys.push(key.into());
    }
    self.ops.push(Op::MakeObj(keys.into()));
    Ok(())
  }

  fn array(&mut self, items: &[ArrayExpressionElement]) -> Res {
    for item in items {
      match item {
        ArrayExpressionElement::SpreadElement(_) | ArrayExpressionElement::Elision(_) => {
          return Err("spread or hole in an array literal")
        }
        other => self.expr(other.as_expression().ok_or("array element")?)?,
      }
    }
    self
      .ops
      .push(Op::MakeArr(u8::try_from(items.len()).map_err(|_| "array too long")?));
    Ok(())
  }

  fn call(&mut self, c: &CallExpression) -> Res {
    let (object, method) = static_member(&c.callee).ok_or("unsupported call")?;
    let known = |global: &str, name: &str| method == name && self.is_ident(object, global);
    if c.optional {
      return Err("unsupported call");
    }
    // `req.get('<name>')`: the argument must be a string literal the analyzer can read now.
    if self.is_ident(object, &self.req) && method == "get" {
      let [Argument::StringLiteral(name)] = &c.arguments[..] else {
        return Err("req.get takes one string literal");
      };
      let name = plain(name.lone_surrogates, name.value.as_str()).ok_or("string with a lone surrogate")?;
      // `req.get` is where Express folds `referrer || referer`; `req.headers.x` reads the map as-is.
      return self.header(name, true);
    }
    if !c.arguments.is_empty() {
      return Err("unsupported call");
    }
    if known("Date", "now") {
      self.ops.push(Op::DateNow);
    } else if known("Math", "random") {
      self.ops.push(Op::Random);
    } else {
      return Err("unsupported call");
    }
    Ok(())
  }

  /// `req.params.x` and `req.query.x` (dot or string-literal bracket access).
  fn request_field(&mut self, e: &Expression) -> Res {
    let (inner, name) = member_parts(e).ok_or("unsupported member access")?;
    let (base, group) = member_parts(inner).ok_or("unsupported member access")?;
    if !self.is_ident(base, &self.req) || name == "__proto__" {
      return Err("unsupported member access");
    }
    match group {
      "params" => {
        let i = self.route_params.iter().position(|p| *p == name);
        let i = i.ok_or("req.params field is not in the route pattern")?;
        self
          .ops
          .push(Op::Param(u8::try_from(i).map_err(|_| "too many route params")?));
      }
      "query" => self.ops.push(Op::Query(name.into())),
      "headers" => {
        // `req.headers` is a plain object keyed by the lower-cased names Node writes, so a mixed-case key is
        // undefined in Express and a prototype name is a function.
        if name != name.to_ascii_lowercase() || proto_name(name) {
          return Err("req.headers key is not a header name");
        }
        self.header(name, false)?;
      }
      "body" => {
        if !self.body {
          return Err("req.body with no JSON body parser before the route");
        }
        if proto_name(name) {
          return Err("req.body reads a prototype property");
        }
        self.needs_body = true;
        self.ops.push(Op::BodyField(name.into()));
      }
      _ => return Err("unsupported member access"),
    }
    Ok(())
  }
}

/// The reply shape every path must agree on: status, `json` or `send`, `res.set` headers, `res.type` content type.
type Reply = (u16, bool, Vec<(Box<str>, Box<str>)>, Option<HeaderValue>);

/// `res`, the status if the chain set one, the headers it collected, and the content type of the last `res.type`.
type Chain<'a, 'e> = (
  &'e Expression<'a>,
  Option<u16>,
  Vec<(&'a str, &'a str)>,
  Option<HeaderValue>,
);

/// Walks the chain in front of a reply — `res.status(201).set('a', 'b')` in either order — and returns the
/// leftmost expression (which must be `res`), the status if one was set, and the headers it collected.
pub(super) fn reply_chain<'a, 'e>(object: &'e Expression<'a>) -> Res<Chain<'a, 'e>> {
  let mut setters = Vec::new();
  let mut status = None;
  let mut mime = None;
  let mut current: &'e Expression<'a> = object;
  while let Expression::CallExpression(call) = current {
    let Some((inner, method)) = static_member(&call.callee) else {
      break;
    };
    if call.optional {
      return Err("optional call in a reply chain");
    }
    match method {
      "set" => {
        let [Argument::StringLiteral(name), Argument::StringLiteral(value)] = &call.arguments[..] else {
          return Err("res.set takes two string literals");
        };
        if name.lone_surrogates || value.lone_surrogates {
          return Err("lone surrogate");
        }
        setters.push((name.value.as_str(), value.value.as_str()));
      }
      "type" => {
        let [Argument::StringLiteral(t)] = &call.arguments[..] else {
          return Err("res.type takes one string literal");
        };
        if t.lone_surrogates {
          return Err("lone surrogate");
        }
        // Every call must resolve, not only the one that wins: an earlier invalid literal throws in Express.
        let value = content_type(t.value.as_str())?;
        // Walked from the reply inward, so the first one seen is the last call, which wins.
        mime = mime.or(Some(value));
      }
      "status" if status.is_none() => {
        let [Argument::NumericLiteral(n)] = &call.arguments[..] else {
          return Err("status is not a number literal");
        };
        status = Some(status_code(n.value)?);
      }
      _ => break,
    }
    current = inner;
  }
  Ok((current, status, setters, mime))
}

/// Properties every JS object answers through its prototype: `req.body.constructor` is a function in Express,
/// and the VM would answer undefined.
fn proto_name(name: &str) -> bool {
  matches!(
    name,
    "constructor"
      | "__proto__"
      | "toString"
      | "toLocaleString"
      | "valueOf"
      | "hasOwnProperty"
      | "isPrototypeOf"
      | "propertyIsEnumerable"
      | "__defineGetter__"
      | "__defineSetter__"
      | "__lookupGetter__"
      | "__lookupSetter__"
  )
}

/// Names the IR reads as globals: a binding with one of them would change what the handler means.
fn reserved(name: &str) -> bool {
  matches!(name, "undefined" | "Date" | "Math")
}

/// The text of a string literal, unless it holds a lone surrogate (Rust strings cannot).
fn plain(lone_surrogates: bool, s: &str) -> Option<&str> {
  (!lone_surrogates).then_some(s)
}

fn arg_expression<'a, 'b>(arg: &'b Argument<'a>) -> Res<&'b Expression<'a>> {
  arg.as_expression().ok_or("spread argument")
}

/// `object.name` or `object["name"]` (no optional chaining).
fn member_parts<'a, 'b>(e: &'b Expression<'a>) -> Option<(&'b Expression<'a>, &'b str)> {
  match e.as_member_expression()? {
    MemberExpression::StaticMemberExpression(m) if !m.optional => Some((&m.object, m.property.name.as_str())),
    MemberExpression::ComputedMemberExpression(m) if !m.optional => match &m.expression {
      Expression::StringLiteral(s) => Some((&m.object, plain(s.lone_surrogates, s.value.as_str())?)),
      _ => None,
    },
    _ => None,
  }
}

fn static_member<'a, 'b>(e: &'b Expression<'a>) -> Option<(&'b Expression<'a>, &'b str)> {
  member_parts(e)
}

/// Status codes whose reply has no special body handling in `res.send`: not 1xx, 204, 205, 304.
fn status_code(n: f64) -> Res<u16> {
  let ok = n.fract() == 0.0 && (200.0..=599.0).contains(&n) && ![204.0, 205.0, 304.0].contains(&n);
  let code = n as u16;
  if ok && hyper::StatusCode::from_u16(code).is_ok_and(|s| s.canonical_reason().is_some()) {
    Ok(code)
  } else {
    Err("status code with special reply handling or no reason phrase")
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::lower::vm::{run, Input};
  use std::borrow::Cow;

  fn reply(src: &str, params: &[&str], values: &[&str], query: Option<&str>) -> Option<Value> {
    let program = lower(src, params).expect("lowers");
    let decoded: Vec<Cow<str>> = values.iter().map(|v| Cow::Borrowed(*v)).collect();
    run(
      &program,
      &Input {
        params: &decoded,
        query,
        headers: &hyper::HeaderMap::new(),
        body: None,
      },
    )
  }

  #[test]
  fn reply_headers_ride_the_program() {
    let src = "(req, res) => res.set('X-A', 'b').status(201).json({ ok: true })";
    let program = lower(src, &[]).expect("chained res.set lowers");
    assert_eq!(program.status, 201);
    assert_eq!(program.headers, vec![(Box::from("x-a"), Box::from("b"))]);
    // Names the reply writer computes, and anything it cannot read now, keep the handler in V8.
    for bad in [
      "(req, res) => res.set('Content-Type', 'text/plain').json({})",
      "(req, res) => res.set('content-length', '1').json({})",
      "(req, res) => res.set('transfer-encoding', 'chunked').json({})",
      "(req, res) => res.set('Connection', 'keep-alive').json({})",
      "(req, res) => res.set(name, 'b').json({})",
    ] {
      assert!(lower(bad, &[]).is_err(), "{bad}");
    }
  }

  #[test]
  fn res_type_resolves_at_compile_time() {
    for (src, want) in [
      ("(req, res) => res.type('html').json({})", "text/html; charset=utf-8"),
      (
        "(req, res) => res.type('Application/XML').send('x')",
        "application/xml; charset=utf-8",
      ),
      (
        "(req, res) => res.status(201).type('txt').type('css').send('x')",
        "text/css; charset=utf-8",
      ),
    ] {
      let program = lower(src, &[]).expect(src);
      assert_eq!(
        program.content_type.as_ref().and_then(|v| v.to_str().ok()),
        Some(want),
        "{src}"
      );
    }
    for bad in [
      "(req, res) => res.type('foo').send('x')",
      "(req, res) => res.type('text/plain; charset=latin1').send('x')",
      "(req, res) => res.type('a b/c').send('x')",
      "(req, res) => res.type(name).send('x')",
      "(req, res) => res.type('a\\n/b').type('css').send('x')",
    ] {
      assert!(lower(bad, &[]).is_err(), "{bad}");
    }
  }

  #[test]
  fn every_path_agrees_on_reply_headers() {
    for bad in [
      "(req, res) => { if (req.params.id === '7') return res.set('x-a', 'b').json({}); return res.json({}) }",
      "(req, res) => { if (req.params.id === '7') return res.type('txt').send('a'); return res.send('b') }",
    ] {
      assert!(lower(bad, &["id"]).is_err(), "{bad}");
    }
    let same = "(req, res) => { if (req.params.id === '7') return res.set('x-a', 'b').json({}); return res.set('x-a', 'b').json({}) }";
    assert!(lower(same, &["id"]).is_ok());
  }

  #[test]
  fn reads_body_fields_when_a_parser_runs_first() {
    let src = "(req, res) => res.json({ n: req.body.n, s: req.body['s'], m: req.body.missing })";
    // Without a parser before the route, `req.body` stays out of the IR.
    assert!(lower(src, &[]).is_err());
    let program = lower_with(src, &[], true).expect("body read lowers");
    assert!(program.needs_body);
    let body: serde_json::Map<String, serde_json::Value> = serde_json::from_str(r#"{"n":7,"s":"x"}"#).expect("object");
    let value = run(
      &program,
      &Input {
        params: &[],
        query: None,
        headers: &hyper::HeaderMap::new(),
        body: Some(&body),
      },
    )
    .expect("reads the fields");
    let mut out = Vec::new();
    vm::json(&value, &mut out).unwrap();
    assert_eq!(String::from_utf8(out).unwrap(), r#"{"n":7,"s":"x"}"#);
    // A nested value is not something the VM holds.
    let nested: serde_json::Map<String, serde_json::Value> = serde_json::from_str(r#"{"n":{"a":1}}"#).expect("object");
    assert!(run(
      &program,
      &Input {
        params: &[],
        query: None,
        headers: &hyper::HeaderMap::new(),
        body: Some(&nested),
      },
    )
    .is_none());
  }

  #[test]
  fn reads_request_headers() {
    let src = "(req, res) => res.json({ c: req.get('Connection'), m: req.get('x-absent') })";
    let program = lower(src, &["id"]).expect("header read lowers");
    let mut headers = hyper::HeaderMap::new();
    headers.insert(
      hyper::header::CONNECTION,
      hyper::header::HeaderValue::from_static("close"),
    );
    let value = run(
      &program,
      &Input {
        params: &[],
        query: None,
        headers: &headers,
        body: None,
      },
    )
    .expect("reads the header");
    let mut out = Vec::new();
    vm::json(&value, &mut out).unwrap();
    assert_eq!(String::from_utf8(out).unwrap(), r#"{"c":"close"}"#);
  }

  #[test]
  fn lowers_if_else_over_comparisons() {
    let src =
      "(req, res) => { if (req.params.id === '7') { return res.json({ a: 1 }) } else { return res.json({ a: 2 }) } }";
    let program = lower(src, &["id"]).expect("if/else lowers");
    assert!(program.ops.iter().any(|op| matches!(op, Op::JumpIfFalse(_))));
    assert!(program.ops.iter().any(|op| matches!(op, Op::Eq)));
    let seven = run(
      &program,
      &Input {
        params: &[Cow::Borrowed("7")],
        query: None,
        headers: &hyper::HeaderMap::new(),
        body: None,
      },
    )
    .expect("seven replies");
    let other = run(
      &program,
      &Input {
        params: &[Cow::Borrowed("8")],
        query: None,
        headers: &hyper::HeaderMap::new(),
        body: None,
      },
    )
    .expect("other replies");
    assert_ne!(seven, other);
  }

  #[test]
  fn lowers_if_without_else() {
    let src = "(req, res) => { const id = req.params.id; if (id !== '7') return res.json({ other: id }); return res.json({ seven: true }) }";
    // Forward jumps only: a reply jumps to the end, so the VM needs no step budget.
    let program = lower(src, &["id"]).expect("if without else lowers");
    let other = run(
      &program,
      &Input {
        params: &[Cow::Borrowed("42")],
        query: None,
        headers: &hyper::HeaderMap::new(),
        body: None,
      },
    )
    .expect("other replies");
    let mut out = Vec::new();
    vm::json(&other, &mut out).unwrap();
    assert_eq!(String::from_utf8(out).unwrap(), r#"{"other":"42"}"#);
  }

  #[test]
  fn lowers_the_supported_shapes() {
    let shapes = [
      "(req, res) => res.json({ id: req.params.id, q: req.query.q, n: Date.now() })",
      "(req, res) => res.json({ n: Math.random() })",
      "function (req, res) { return res.status(201).json([1, 'a', null]) }",
      "(a, b) => { const x = a.params['id']; b.send(`id=${x}`) }",
      "(req, res) => res.send('a' + req.params.id)",
    ];
    for s in shapes {
      assert!(lower(s, &["id"]).is_ok(), "{s}");
    }
  }

  #[test]
  fn evaluates_inputs_per_request() {
    let src = "(req, res) => res.json({ id: req.params.id, q: req.query.q, t: `v${req.query.q}` })";
    let a = reply(src, &["id"], &["7"], Some("q=a+b"));
    let b = reply(src, &["id"], &["8"], None);
    assert_ne!(a, b);
    let mut out = Vec::new();
    vm::json(&b.unwrap(), &mut out).unwrap();
    assert_eq!(String::from_utf8(out).unwrap(), r#"{"id":"8","t":"vundefined"}"#);
  }

  #[test]
  #[test]
  fn rejects_branch_shapes_it_cannot_keep() {
    let bad = [
      // A flat local slot would leak out of the branch.
      "(req, res) => { if (req.query.q) { const a = 1; return res.json({ a }) } return res.json({ a: 0 }) }",
      // The first statement replied on every path, so the second can never run.
      "(req, res) => { if (req.query.q) return res.json({ a: 1 }); else return res.json({ a: 2 }); return res.json({ a: 3 }) }",
      // An expression that is not a reply has an effect the IR does not model.
      "(req, res) => { if (req.query.q) req.params.id; return res.json({ a: 1 }) }",
    ];
    for (src, _) in bad.iter().map(|s| (s, ())) {
      assert!(lower(src, &["id"]).is_err(), "{src}");
    }
  }

  fn rejects_what_it_cannot_prove() {
    let bad = [
      "(req, res) => res.json({ n: ++hits })",
      "(req, res) => res.json({ id: counter })",
      "(req, res) => res.json({ x: this.x })",
      "async (req, res) => res.json({})",
      "(req, res, next) => res.json({})",
      "(req, res) => { res.set('a', 'b'); res.json({}) }",
      "(req, res) => res.json({ x: req.params.nope })",
      "(req, res) => res.json({ x: req.headers.a })",
      "(req, res) => res.json({ ...req.query })",
      "(req, res) => res.json({ 1: 1 })",
      "(req, res) => res.status(204).json({})",
      "(req, res) => res.status(code).json({})",
      "(req, res) => { const a = a; res.json({ a }) }",
      "(req, res) => { let a = 1; res.json({ a }) }",
      "foo(req, res) { res.json({}) }",
      "function () { [native code] }",
      "(Date, res) => res.json({ n: Date.now() })",
      "(req, undefined) => undefined.send('x')",
      "(Math, res) => res.json({ n: Math.random() })",
      "(req, res) => res.json({ n: Math.floor(1.5) })",
      "function Date(req, res) { return res.json({ n: Date.now() }) }",
      "function undefined(req, res) { return res.send('' + undefined) }",
    ];
    for s in bad {
      assert!(lower(s, &["id"]).is_err(), "{s}");
    }
  }
}
