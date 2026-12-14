//! The original JS function runs, including closure calls and mutations. Prove only that the
//! request cannot escape, and that each exit is a single JSON reply with an ordinary status.
use super::*;

pub(crate) fn accepts(src: &str, get: bool) -> bool {
  accepts_with_cookies(src, get, false)
}

pub(crate) fn accepts_with_cookies(src: &str, get: bool, cookies: bool) -> bool {
  let allocator = Allocator::default();
  let text = format!("(\n{src}\n)");
  let parsed = Parser::new(&allocator, &text, SourceType::script()).parse();
  if parsed.diagnostics.has_errors() {
    return false;
  }
  let [Statement::ExpressionStatement(stmt)] = &parsed.program.body[..] else {
    return false;
  };
  let Expression::ParenthesizedExpression(expr) = &stmt.expression else {
    return false;
  };
  let Expression::ArrowFunctionExpression(f) = &expr.expression else {
    return false;
  };
  let mut c = Compiler::new(&[]);
  c.json_get = get;
  c.json_cookies = cookies;
  if f.r#async || c.bind_params(&f.params).is_err() {
    return false;
  }
  match &f.body {
    ArrowFunctionBody::FunctionBody(b) => {
      let Some((end, prefix)) = b.statements.split_last() else {
        return false;
      };
      prefix.iter().all(|s| c.json_prefix(s)) && c.json_exit(end)
    }
    expr => expr.as_expression().is_some_and(|e| c.json_reply(e)),
  }
}

impl Compiler<'_> {
  fn json_prefix(&self, s: &Statement) -> bool {
    match s {
      Statement::VariableDeclaration(d) if d.kind == VariableDeclarationKind::Const => d.declarations.iter().all(|v| {
        let simple = match &v.id {
          BindingPattern::BindingIdentifier(_) => true,
          BindingPattern::ObjectPattern(p) => {
            p.rest.is_none()
              && p
                .properties
                .iter()
                .all(|prop| !prop.computed && matches!(prop.value, BindingPattern::BindingIdentifier(_)))
          }
          _ => false,
        };
        simple && v.init.as_ref().is_some_and(|e| self.json_value(e))
      }),
      Statement::IfStatement(i) if i.alternate.is_none() => {
        matches!(i.consequent, Statement::ReturnStatement(_))
          && self.json_value(&i.test)
          && self.json_exit(&i.consequent)
      }
      _ => false,
    }
  }

  fn json_exit(&self, s: &Statement) -> bool {
    match s {
      Statement::ReturnStatement(r) => r.argument.as_ref().is_some_and(|e| self.json_reply(e)),
      Statement::ExpressionStatement(e) => self.json_reply(&e.expression),
      _ => false,
    }
  }

  fn json_reply(&self, e: &Expression) -> bool {
    let Expression::CallExpression(call) = e else {
      return false;
    };
    let Some((obj, "json")) = member_parts(&call.callee) else {
      return false;
    };
    let [Argument::ObjectExpression(o)] = &call.arguments[..] else {
      return false;
    };
    // Only res.status may sit in front: the `JsonReply` stand-in for `res` (lib/native.js) has no set or type.
    reply_chain(obj)
      .is_ok_and(|(base, _, setters, mime)| setters.is_empty() && mime.is_none() && self.is_ident(base, &self.res))
      && o.properties.iter().all(|p| {
        matches!(p, ObjectPropertyKind::ObjectProperty(p) if !p.computed && !p.method
        && p.key.static_name().is_some_and(|k| k != "toJSON" && k != "__proto__")
        && self.json_value(&p.value))
      })
  }

  fn json_value(&self, e: &Expression) -> bool {
    let safe = |id: &str| id != self.req && id != self.res && id != "eval" && id != "arguments";
    match e {
      Expression::Identifier(i) => safe(&i.name),
      Expression::StringLiteral(_)
      | Expression::NumericLiteral(_)
      | Expression::BooleanLiteral(_)
      | Expression::NullLiteral(_) => true,
      Expression::UpdateExpression(u) => {
        matches!(&u.argument, oxc_ast::ast::SimpleAssignmentTarget::AssignmentTargetIdentifier(i) if safe(&i.name))
      }
      Expression::BinaryExpression(b) => self.json_value(&b.left) && self.json_value(&b.right),
      Expression::StaticMemberExpression(m) => {
        if self.is_ident(&m.object, &self.req) {
          if self.json_get {
            matches!(m.property.name.as_str(), "params" | "query")
              || (self.json_cookies && m.property.name == "cookies")
          } else {
            m.property.name == "body"
          }
        } else {
          self.json_value(&m.object)
        }
      }
      Expression::CallExpression(c) => {
        self.json_value(&c.callee)
          && c
            .arguments
            .iter()
            .all(|a| a.as_expression().is_some_and(|e| self.json_value(e)))
      }
      Expression::ArrowFunctionExpression(f) => {
        f.params.rest.is_none()
          && f
            .params
            .items
            .iter()
            .all(|p| p.initializer.is_none() && matches!(p.pattern, BindingPattern::BindingIdentifier(_)))
          && f.body.as_expression().is_some_and(|e| self.json_value(e))
      }
      _ => false,
    }
  }
}

#[cfg(test)]
#[test]
fn only_body_reads_and_terminal_json() {
  assert!(accepts("(a,b)=>b.json({ value: a.body.x, n: ++counter })", false));
  let get = "(a,b)=>b.json({ value: a.params.x, q: a.query.q })";
  assert!(accepts(get, true));
  assert!(!accepts(get, false));
  assert!(!accepts("(a,b)=>b.json({ value: a.body })", true));
  for bad in [
    "a",
    "b",
    "a.headers",
    "leak(a)",
    "eval('a')",
    "a.body.map(x => b)",
    "++a.x",
  ] {
    assert!(!accepts(&format!("(a,b)=>b.json({{value:{bad}}})"), false), "{bad}");
  }
}
