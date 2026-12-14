//! RX-30: opt-in JSON body validation (`express.validate({ body })`), on the serde_json subset of JSON Schema
//! 2020-12 that covers common API bodies. The schema is compiled once (here and at `listen()`, through
//! `validate_schema`), so an unsupported keyword throws when the app is built instead of answering differently.
//!
//! A lowered route (RX-25) checks the buffered body before any JS runs and answers 400 itself; the same decisions
//! come from `lib/validate.js` when the route stays in V8, and `test/native/validate-parity.test.mjs` pins both to Ajv.
use napi::bindgen_prelude::Error;
use napi_derive::napi;
use serde_json::{Map, Value};

/// `Object.prototype`'s own names plus `__proto__`. Ajv reads a parsed body through the prototype chain, while the
/// JSON buffered here holds own keys only, so a schema that names one of these throws instead of answering.
const PROTOTYPE: [&str; 12] = [
  "__proto__",
  "constructor",
  "__defineGetter__",
  "__defineSetter__",
  "hasOwnProperty",
  "__lookupGetter__",
  "__lookupSetter__",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toLocaleString",
  "toString",
  "valueOf",
];

/// The JSON types a `type` keyword may name, as `check_type` matches them.
const TYPES: [&str; 7] = ["null", "boolean", "number", "integer", "string", "array", "object"];

/// One failed check: where in the body, which keyword, and the message Ajv would give.
pub struct Failure {
  instance_path: String,
  keyword: &'static str,
  message: String,
}

impl Failure {
  /// The 400 body: `{"errors":[{instancePath,keyword,message}]}`, the same bytes `lib/validate.js` sends.
  pub fn body(&self) -> Vec<u8> {
    let error = serde_json::json!({
      "instancePath": self.instance_path,
      "keyword": self.keyword,
      "message": self.message,
    });
    serde_json::to_vec(&serde_json::json!({ "errors": [error] })).unwrap_or_default()
  }
}

/// The compiled schema, or the reason it is not in the subset: the keyword, or the prototype name.
pub fn compile(text: &str) -> Result<Value, String> {
  let schema: Value = serde_json::from_str(text).map_err(|e| format!("validate: the schema is not JSON ({e})"))?;
  supported(&schema)?;
  Ok(schema)
}

/// `compile` for the setup call from JS: throws when the schema is outside the subset.
#[napi(catch_unwind)]
pub fn validate_schema(schema: String) -> napi::Result<()> {
  compile(&schema).map(|_| ()).map_err(Error::from_reason)
}

/// Walks the schema once, rejecting every keyword `check` would ignore.
fn supported(schema: &Value) -> Result<(), String> {
  let Some(map) = schema.as_object() else {
    return Err("validate: a schema must be an object".into());
  };
  for (key, value) in map {
    keyword(key, value)?;
  }
  Ok(())
}

fn keyword(key: &str, value: &Value) -> Result<(), String> {
  match key {
    "type" => types(value),
    "properties" => properties(value),
    "required" => names(value, "required"),
    "additionalProperties" => boolean(value, key),
    "items" => supported(value),
    "const" => Ok(()),
    "enum" => array(value, key),
    "minimum" | "maximum" => number(value, key),
    "minLength" | "maxLength" | "minItems" | "maxItems" => count(value, key),
    other => Err(format!(
      "validate: unsupported keyword {other:?} (supported: type, properties, required, additionalProperties, items, enum, const, minimum, maximum, minLength, maxLength, minItems, maxItems)"
    )),
  }
}

fn types(value: &Value) -> Result<(), String> {
  match value {
    Value::String(name) => single_type(name),
    Value::Array(items) => items.iter().try_for_each(|item| match item {
      Value::String(name) => single_type(name),
      _ => Err("validate: type must be a string or an array of strings".into()),
    }),
    _ => Err("validate: type must be a string or an array of strings".into()),
  }
}

fn single_type(name: &str) -> Result<(), String> {
  if TYPES.contains(&name) {
    Ok(())
  } else {
    Err(format!("validate: unknown type {name:?}"))
  }
}

fn properties(value: &Value) -> Result<(), String> {
  let Some(map) = value.as_object() else {
    return Err("validate: properties must be an object".into());
  };
  for (name, sub) in map {
    if PROTOTYPE.contains(&name.as_str()) {
      return Err(format!(
        "validate: prototype name {name:?} in properties (Ajv reads it from Object.prototype)"
      ));
    }
    supported(sub)?;
  }
  Ok(())
}

fn names(value: &Value, key: &str) -> Result<(), String> {
  let Some(items) = value.as_array() else {
    return Err(format!("validate: {key} must be an array of strings"));
  };
  for item in items {
    let Some(name) = item.as_str() else {
      return Err(format!("validate: {key} must be an array of strings"));
    };
    if PROTOTYPE.contains(&name) {
      return Err(format!(
        "validate: prototype name {name:?} in {key} (Ajv reads it from Object.prototype)"
      ));
    }
  }
  Ok(())
}

fn boolean(value: &Value, key: &str) -> Result<(), String> {
  if value.is_boolean() {
    Ok(())
  } else {
    Err(format!("validate: {key} must be true or false"))
  }
}

fn array(value: &Value, key: &str) -> Result<(), String> {
  if value.is_array() {
    Ok(())
  } else {
    Err(format!("validate: {key} must be an array"))
  }
}

fn number(value: &Value, key: &str) -> Result<(), String> {
  if value.is_number() {
    Ok(())
  } else {
    Err(format!("validate: {key} must be a number"))
  }
}

fn count(value: &Value, key: &str) -> Result<(), String> {
  if value.as_u64().is_some() {
    Ok(())
  } else {
    Err(format!("validate: {key} must be a non-negative integer"))
  }
}

/// Validates `value` against a schema `compile` accepted. None: valid.
pub fn check(schema: &Value, value: &Value) -> Option<Failure> {
  check_at(schema, value, &mut String::new())
}

fn check_at(schema: &Value, value: &Value, path: &mut String) -> Option<Failure> {
  let map = schema.as_object()?;
  if let Some(types) = map.get("type") {
    if !types_ok(types, value) {
      return fail(path, "type", format!("must be {}", type_names(types)));
    }
  }
  if let Some(allowed) = map.get("enum").and_then(Value::as_array) {
    if !allowed.iter().any(|a| equal(a, value)) {
      return fail(path, "enum", "must be equal to one of the allowed values".into());
    }
  }
  if let Some(want) = map.get("const") {
    if !equal(want, value) {
      return fail(path, "const", "must be equal to constant".into());
    }
  }
  match value {
    Value::String(s) => check_string(map, s, path),
    Value::Number(n) => check_number(map, n.as_f64().unwrap_or(f64::NAN), path),
    Value::Array(items) => check_array(map, items, path),
    Value::Object(obj) => check_object(map, obj, path),
    Value::Null | Value::Bool(_) => None,
  }
}

fn check_string(schema: &Map<String, Value>, s: &str, path: &str) -> Option<Failure> {
  // JSON Schema counts code points, and so does Ajv (its `ucs2length`): an emoji is one character, not two.
  let len = u64::try_from(s.chars().count()).unwrap_or(u64::MAX);
  if let Some(min) = bound(schema, "minLength").filter(|min| len < *min) {
    return fail(path, "minLength", format!("must NOT have fewer than {min} characters"));
  }
  if let Some(max) = bound(schema, "maxLength").filter(|max| len > *max) {
    return fail(path, "maxLength", format!("must NOT have more than {max} characters"));
  }
  None
}

fn check_number(schema: &Map<String, Value>, n: f64, path: &str) -> Option<Failure> {
  if let Some(min) = schema.get("minimum").and_then(Value::as_f64) {
    if n < min {
      return fail(path, "minimum", format!("must be >= {}", bound_text(schema, "minimum")));
    }
  }
  if let Some(max) = schema.get("maximum").and_then(Value::as_f64) {
    if n > max {
      return fail(path, "maximum", format!("must be <= {}", bound_text(schema, "maximum")));
    }
  }
  None
}

fn check_array(schema: &Map<String, Value>, items: &[Value], path: &mut String) -> Option<Failure> {
  let len = items.len() as u64;
  if let Some(min) = bound(schema, "minItems").filter(|min| len < *min) {
    return fail(path, "minItems", format!("must NOT have fewer than {min} items"));
  }
  if let Some(max) = bound(schema, "maxItems").filter(|max| len > *max) {
    return fail(path, "maxItems", format!("must NOT have more than {max} items"));
  }
  let sub = schema.get("items")?;
  for (i, item) in items.iter().enumerate() {
    let depth = path.len();
    path.push('/');
    path.push_str(&i.to_string());
    let found = check_at(sub, item, path);
    path.truncate(depth);
    if found.is_some() {
      return found;
    }
  }
  None
}

fn check_object(schema: &Map<String, Value>, obj: &Map<String, Value>, path: &mut String) -> Option<Failure> {
  if let Some(names) = schema.get("required").and_then(Value::as_array) {
    for name in names.iter().filter_map(Value::as_str) {
      if !obj.contains_key(name) {
        return fail(path, "required", format!("must have required property '{name}'"));
      }
    }
  }
  if let Some(props) = schema.get("properties").and_then(Value::as_object) {
    let found = check_properties(props, obj, path);
    if found.is_some() {
      return found;
    }
  }
  if schema.get("additionalProperties") == Some(&Value::Bool(false)) {
    let props = schema.get("properties").and_then(Value::as_object);
    if obj.keys().any(|k| !props.is_some_and(|p| p.contains_key(k.as_str()))) {
      return fail(
        path,
        "additionalProperties",
        "must NOT have additional properties".into(),
      );
    }
  }
  None
}

fn check_properties(props: &Map<String, Value>, obj: &Map<String, Value>, path: &mut String) -> Option<Failure> {
  for (name, sub) in props {
    let Some(value) = obj.get(name) else { continue };
    let depth = path.len();
    path.push('/');
    escape(name, path);
    let found = check_at(sub, value, path);
    path.truncate(depth);
    if found.is_some() {
      return found;
    }
  }
  None
}

/// JSON Pointer: `~` and `/` escape, as Ajv's `instancePath`.
fn escape(key: &str, path: &mut String) {
  for c in key.chars() {
    match c {
      '~' => path.push_str("~0"),
      '/' => path.push_str("~1"),
      other => path.push(other),
    }
  }
}

/// The schema's own number text, so the message reads as the author wrote it (Ajv prints the JS number).
fn bound_text(schema: &Map<String, Value>, key: &str) -> String {
  schema.get(key).map(Value::to_string).unwrap_or_default()
}

/// A non-negative integer keyword (`minLength`, `minItems`, ...), already checked by `compile`.
fn bound(schema: &Map<String, Value>, key: &str) -> Option<u64> {
  schema.get(key).and_then(Value::as_u64)
}

fn fail(path: &str, keyword: &'static str, message: String) -> Option<Failure> {
  Some(Failure {
    instance_path: path.to_owned(),
    keyword,
    message,
  })
}

fn types_ok(types: &Value, value: &Value) -> bool {
  match types {
    Value::String(name) => type_ok(name, value),
    Value::Array(names) => names.iter().any(|n| n.as_str().is_some_and(|n| type_ok(n, value))),
    _ => false,
  }
}

fn type_ok(name: &str, value: &Value) -> bool {
  match name {
    "null" => value.is_null(),
    "boolean" => value.is_boolean(),
    // Ajv reads `type: number` as `typeof data == "number" && isFinite(data)`.
    "number" => value.as_f64().is_some_and(f64::is_finite),
    "integer" => value.as_f64().is_some_and(|f| f.is_finite() && f.fract() == 0.0),
    "string" => value.is_string(),
    "array" => value.is_array(),
    "object" => value.is_object(),
    _ => false,
  }
}

/// Ajv's message for a `type` keyword: the names it accepts, comma separated, in schema order.
fn type_names(types: &Value) -> String {
  let names: Vec<&str> = match types {
    Value::String(name) => vec![name.as_str()],
    Value::Array(items) => items.iter().filter_map(Value::as_str).collect(),
    _ => Vec::new(),
  };
  names.join(",")
}

/// JSON equality for `enum`/`const`. Numbers compare as `f64`, because JS (and so Ajv) holds every JSON number
/// as a double: `1 === 1.0`, and an integer past 2^53 is the double it rounds to.
fn equal(a: &Value, b: &Value) -> bool {
  match (a, b) {
    (Value::Null, Value::Null) => true,
    (Value::Bool(x), Value::Bool(y)) => x == y,
    (Value::Number(x), Value::Number(y)) => match (x.as_f64(), y.as_f64()) {
      (Some(x), Some(y)) => x == y,
      _ => x == y,
    },
    (Value::String(x), Value::String(y)) => x == y,
    (Value::Array(x), Value::Array(y)) => x.len() == y.len() && x.iter().zip(y).all(|(a, b)| equal(a, b)),
    (Value::Object(x), Value::Object(y)) => {
      x.len() == y.len() && x.iter().all(|(k, v)| y.get(k).is_some_and(|w| equal(v, w)))
    }
    _ => false,
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  fn schema(text: &str) -> Value {
    compile(text).expect("schema")
  }

  fn body(text: &str) -> Value {
    serde_json::from_str(text).expect("body")
  }

  fn valid(schema_text: &str, body_text: &str) -> bool {
    check(&schema(schema_text), &body(body_text)).is_none()
  }

  #[test]
  fn types_match_ajv() {
    assert!(valid(r#"{"type":"string"}"#, r#"{"v":"a"}"#) == false);
    assert!(valid(r#"{"properties":{"v":{"type":"string"}}}"#, r#"{"v":"a"}"#));
    assert!(!valid(r#"{"properties":{"v":{"type":"string"}}}"#, r#"{"v":1}"#));
    assert!(valid(r#"{"properties":{"v":{"type":"number"}}}"#, r#"{"v":1.5}"#));
    // 1.0 and 1e2 are integers; 1.5 is not; an integer past 2^53 still is.
    assert!(valid(r#"{"properties":{"v":{"type":"integer"}}}"#, r#"{"v":1.0}"#));
    assert!(valid(r#"{"properties":{"v":{"type":"integer"}}}"#, r#"{"v":1e2}"#));
    assert!(!valid(r#"{"properties":{"v":{"type":"integer"}}}"#, r#"{"v":1.5}"#));
    assert!(valid(
      r#"{"properties":{"v":{"type":"integer"}}}"#,
      r#"{"v":9007199254740993}"#
    ));
    assert!(valid(
      r#"{"properties":{"v":{"type":["integer","boolean"]}}}"#,
      r#"{"v":true}"#
    ));
    assert!(!valid(
      r#"{"properties":{"v":{"type":["integer","boolean"]}}}"#,
      r#"{"v":"x"}"#
    ));
    assert!(valid(r#"{"properties":{"v":{"type":"null"}}}"#, r#"{"v":null}"#));
    assert!(valid(r#"{"properties":{"v":{"type":"array"}}}"#, r#"{"v":[]}"#));
    assert!(valid(r#"{"properties":{"v":{"type":"object"}}}"#, r#"{"v":{}}"#));
    assert!(!valid(r#"{"properties":{"v":{"type":"object"}}}"#, r#"{"v":[]}"#));
  }

  #[test]
  fn type_agnostic_keywords_apply_per_type() {
    // Ajv skips a keyword whose value is not of the keyword's type.
    assert!(valid(r#"{"properties":{"v":{"minimum":1}}}"#, r#"{"v":"5"}"#));
    assert!(valid(r#"{"properties":{"v":{"minLength":2}}}"#, r#"{"v":5}"#));
    assert!(valid(
      r#"{"properties":{"v":{"items":{"type":"number"}}}}"#,
      r#"{"v":{}}"#
    ));
    assert!(!valid(r#"{"properties":{"v":{"minimum":1}}}"#, r#"{"v":0.999}"#));
  }

  #[test]
  fn enum_and_const_compare_json_values() {
    assert!(valid(
      r#"{"properties":{"v":{"enum":["a","b",1,null]}}}"#,
      r#"{"v":1.0}"#
    ));
    assert!(!valid(
      r#"{"properties":{"v":{"enum":["a","b",1,null]}}}"#,
      r#"{"v":"1"}"#
    ));
    assert!(valid(r#"{"properties":{"v":{"const":0}}}"#, r#"{"v":-0}"#));
    assert!(!valid(r#"{"properties":{"v":{"const":0}}}"#, r#"{"v":false}"#));
    let nested = r#"{"properties":{"v":{"const":{"a":[1,{"b":null}]}}}}"#;
    assert!(valid(nested, r#"{"v":{"a":[1,{"b":null}]}}"#));
    assert!(!valid(nested, r#"{"v":{"a":[1,{"b":0}]}}"#));
    assert!(!valid(nested, r#"{"v":{"a":[1,{"b":null}],"c":1}}"#));
  }

  #[test]
  fn lengths_count_code_points() {
    // Ajv counts Unicode code points (its `ucs2length`), so one emoji is one character and `'😀'.length` is not
    // what the keyword measures.
    assert!(valid(r#"{"properties":{"v":{"maxLength":2}}}"#, r#"{"v":"😀😀"}"#));
    assert!(!valid(r#"{"properties":{"v":{"maxLength":1}}}"#, r#"{"v":"😀😀"}"#));
    assert!(valid(r#"{"properties":{"v":{"minLength":1}}}"#, r#"{"v":"😀"}"#));
    assert!(!valid(r#"{"properties":{"v":{"minLength":2}}}"#, r#"{"v":"😀"}"#));
  }

  #[test]
  fn objects_require_and_bound_keys() {
    assert!(valid(r#"{"type":"object","required":["a"]}"#, r#"{"a":null}"#));
    assert!(!valid(r#"{"type":"object","required":["a"]}"#, r#"{"b":1}"#));
    let strict = r#"{"properties":{"a":{"type":"integer"}},"required":["a"],"additionalProperties":false}"#;
    assert!(valid(strict, r#"{"a":1}"#));
    assert!(!valid(strict, r#"{"a":1,"b":2}"#));
    assert!(!valid(r#"{"additionalProperties":false}"#, r#"{"a":1}"#));
    assert!(valid(r#"{"type":"object","additionalProperties":true}"#, r#"{"x":1}"#));
  }

  #[test]
  fn arrays_check_items_and_counts() {
    assert!(!valid(
      r#"{"properties":{"v":{"items":{"type":"integer"}}}}"#,
      r#"{"v":[[1]]}"#
    ));
    assert!(!valid(
      r#"{"properties":{"v":{"items":{"items":{"type":"integer"}}}}}"#,
      r#"{"v":[[1.5]]}"#
    ));
    assert!(!valid(r#"{"properties":{"v":{"minItems":1}}}"#, r#"{"v":[]}"#));
    assert!(!valid(r#"{"properties":{"v":{"maxItems":2}}}"#, r#"{"v":[1,2,3]}"#));
  }

  #[test]
  fn a_failure_names_its_path_and_keyword() {
    let found = check(
      &schema(r#"{"type":"object","properties":{"u":{"type":"object","properties":{"id":{"type":"integer"}}}}}"#),
      &body(r#"{"u":{"id":1.5}}"#),
    )
    .unwrap();
    assert_eq!(found.instance_path, "/u/id");
    assert_eq!(found.keyword, "type");
    assert_eq!(found.message, "must be integer");
    assert_eq!(
      String::from_utf8(found.body()).unwrap(),
      r#"{"errors":[{"instancePath":"/u/id","keyword":"type","message":"must be integer"}]}"#
    );
    let found = check(&schema(r#"{"required":["a"]}"#), &body(r#"{}"#)).unwrap();
    assert_eq!(found.message, "must have required property 'a'");
    let found = check(&schema(r#"{"properties":{"v":{"minimum":1}}}"#), &body(r#"{"v":0}"#)).unwrap();
    assert_eq!(found.keyword, "minimum");
    assert_eq!(found.message, "must be >= 1");
  }

  #[test]
  fn paths_escape_json_pointer() {
    let found = check(
      &schema(r#"{"properties":{"a/b":{"type":"null"}}}"#),
      &body(r#"{"a/b":1}"#),
    )
    .unwrap();
    assert_eq!(found.instance_path, "/a~1b");
  }

  #[test]
  fn json_pointer_indexes_are_reported() {
    let found = check(&schema(r#"{"items":{"type":"number"}}"#), &body(r#"[1,"2"]"#)).unwrap();
    assert_eq!(found.instance_path, "/1");
  }

  #[test]
  fn unsupported_keywords_and_prototype_names_throw() {
    for (text, needle) in [
      (r#"{"properties":{"v":{"pattern":"a"}}}"#, "pattern"),
      (r##"{"properties":{"v":{"$ref":"#/a"}}}"##, "$ref"),
      (r#"{"properties":{"constructor":{"type":"string"}}}"#, "constructor"),
      (r#"{"required":["__proto__"]}"#, "__proto__"),
      (r#"{"properties":{"v":{"type":"foo"}}}"#, "foo"),
      (r#"{"properties":{"v":{"type":1}}}"#, "type"),
      (r#"{"properties":{"v":{"minimum":"1"}}}"#, "minimum"),
      (r#"{"properties":{"v":{"minLength":-1}}}"#, "minLength"),
      (r#"{"properties":{"v":true}}"#, "schema"),
      ("not json", "validate"),
    ] {
      let err = compile(text).expect_err(text);
      assert!(err.contains(needle), "{text}: {err}");
    }
  }

  #[test]
  fn every_supported_keyword_compiles() {
    let text = r#"{"type":"object","required":["a"],"additionalProperties":false,"properties":{"a":{"type":["string","null"],"minLength":1,"maxLength":5,"enum":["x"],"const":"x","minimum":1,"maximum":2,"minItems":1,"maxItems":2,"items":{"type":"number"}}}}"#;
    let schema = schema(text);
    assert!(check(&schema, &body(r#"{"a":"x"}"#)).is_none());
  }
}
