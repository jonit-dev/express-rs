//! The flat IR a lowered handler runs as (RX-25). One `Program` per route, built once at `listen()`
//! and executed per request by `vm::run`. The ops form a postfix stack program: no jumps in tier 1.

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
}

/// The reply a handler gives: `res.status(status).json(value)` or `.send(value)`.
#[derive(Debug)]
pub struct Program {
  pub ops: Vec<Op>,
  pub locals: u8,
  pub status: u16,
  pub json: bool,
}
