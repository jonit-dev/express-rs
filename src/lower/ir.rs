//! The flat IR a lowered handler runs as (RX-25). One `Program` per route, built once at `listen()`
//! and executed per request by `vm::run`. The ops form a postfix stack program: no jumps in tier 1.

use hyper::header::{HeaderName, HeaderValue};

/// A JS value the VM can hold. Anything else makes the analyzer reject the handler or the VM deopt.
#[derive(Clone, Debug, PartialEq)]
pub enum Value {
  Undefined,
  Null,
  Bool(bool),
  Num(f64),
  Str(String),
  Arr(Vec<Value>),
  /// Own enumerable string keys in insertion order (the analyzer rejects integer-like keys).
  Obj(Vec<(Box<str>, Value)>),
}

#[derive(Debug)]
pub enum Op {
  /// Push a literal from the handler source.
  Const(Value),
  /// Push route parameter `n` (index in the route pattern), already percent-decoded.
  Param(u8),
  /// Push `req.query[name]`: a string, or undefined when the key is absent.
  Query(Box<str>),
  /// Push `req.headers.<name>` / `req.get('<name>')`: the value, or undefined when absent. Express folds
  /// `referer` and `referrer` into one header, so a miss on `name` tries `fallback`.
  Header {
    name: HeaderName,
    fallback: Option<HeaderName>,
    /// Treat an empty value as absent: Express's `referrer || referer` skips a falsy one.
    empty_is_miss: bool,
  },
  /// Push `req.body.<name>`: a top-level field of the parsed JSON body. Deopts when the body is not an object or
  /// the value is not a primitive the VM holds.
  BodyField(Box<str>),
  /// Push `Date.now()`.
  DateNow,
  /// Push `Math.random()`: a uniform double in [0, 1), fresh per call.
  Random,
  Load(u8),
  Store(u8),
  /// `a + b` over two numbers or with at least one string.
  Add,
  /// Pop `n` values, join their JS `ToString`: a template literal.
  Concat(u8),
  /// Pop one value per key into an object literal.
  MakeObj(Box<[Box<str>]>),
  MakeArr(u8),
  /// `a === b` / `a !== b` over primitives; an array or object operand deopts.
  Eq,
  Ne,
  /// `a < b` and friends. Numbers only: any other operand pair deopts, because JS compares strings by
  /// UTF-16 code unit while Rust compares UTF-8 bytes.
  Lt,
  Le,
  Gt,
  Ge,
  /// Pop a value and jump forward when it is falsy (JS `ToBoolean`).
  JumpIfFalse(u32),
  /// Jump forward unconditionally: the end of an `if` branch.
  Jump(u32),
  /// End the path: the one value on the stack is the reply body, sent with `Program::replies[n]`.
  Reply(u8),
}

impl Value {
  /// JS `ToBoolean` for the values the VM can hold.
  pub fn truthy(&self) -> bool {
    match self {
      Value::Undefined | Value::Null => false,
      Value::Bool(b) => *b,
      Value::Num(n) => *n != 0.0 && !n.is_nan(),
      Value::Str(s) => !s.is_empty(),
      Value::Arr(_) | Value::Obj(_) => true,
    }
  }
}

/// One reply shape: `res.status(status).set(...).type(...).json(value)` or `.send(value)`. Each path of a handler
/// ends in an `Op::Reply` naming its own shape, so branches may answer with different statuses and headers.
#[derive(Debug, PartialEq)]
pub struct Reply {
  pub status: u16,
  pub json: bool,
  /// Headers set with `res.set('<name>', '<value>')`, applied before the computed ones. Names the reply
  /// writer computes (`content-type`, `content-length`, `etag`, `x-powered-by`) are rejected at compile time,
  /// so nothing here can fight them.
  pub headers: Vec<(Box<str>, Box<str>)>,
  /// The `content-type` a `res.type('<literal>')` resolves to, computed at compile time. `None` keeps the
  /// writer's default for the reply kind.
  pub content_type: Option<HeaderValue>,
}

/// A lowered handler: its ops and the reply shapes its paths end with.
#[derive(Debug)]
pub struct Program {
  pub ops: Vec<Op>,
  pub locals: u8,
  pub replies: Vec<Reply>,
  /// True when the answer needs the buffered body: the handler reads `req.body`, or a schema checks it. Such a
  /// route is answered only after the body is buffered, never on the early path.
  pub needs_body: bool,
  /// True when `express.json()` runs before this route: the parser may answer 400/413 itself, so the lowered
  /// path only answers requests that cannot carry a body.
  pub after_body: bool,
}
