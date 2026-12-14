// RX-30: `express.validate({ body })`, opt-in JSON body validation. The schema subset is compiled by Rust
// (src/native/validate.rs) at setup, so an unsupported keyword or a prototype name throws there. The check itself runs
// twice: in Rust on the lowered path (RX-25, no JS call) and here when the route stays in V8, with the same decisions
// and the same 400 body. `test/native/validate-parity.test.mjs` pins both to Ajv.
const { validateSchema } = require('../index.js')

const NATIVE = Symbol.for('express-rs.native')

// Deep JSON equality for `enum` and `const`. `===` already matches Ajv on every number (1 === 1.0) and on -0 === 0.
function equal(a, b) {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && equal(a[k], b[k]))
}

function oneType(name, value) {
  if (name === 'null') return value === null
  if (name === 'integer') return Number.isInteger(value)
  if (name === 'number') return typeof value === 'number' && Number.isFinite(value) // Ajv: isFinite, so not Infinity
  if (name === 'array') return Array.isArray(value)
  if (name === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value)
  return typeof value === name
}

const typeOk = (types, value) => (Array.isArray(types) ? types : [types]).some((t) => oneType(t, value))
const typeNames = (types) => (Array.isArray(types) ? types : [types]).join(',')

// JSON Pointer escaping, as Ajv's instancePath.
const pointer = (key) => String(key).replaceAll('~', '~0').replaceAll('/', '~1')

function fail(path, keyword, message) {
  return [{ instancePath: path, keyword, message }]
}

function checkString(schema, value, path) {
  // JSON Schema counts code points, and so does Ajv (its `ucs2length`): an emoji is one character, not two.
  const { length } = [...value]
  if (schema.minLength !== undefined && length < schema.minLength)
    return fail(path, 'minLength', `must NOT have fewer than ${schema.minLength} characters`)
  if (schema.maxLength !== undefined && length > schema.maxLength)
    return fail(path, 'maxLength', `must NOT have more than ${schema.maxLength} characters`)
  return undefined
}

function checkNumber(schema, value, path) {
  if (schema.minimum !== undefined && value < schema.minimum)
    return fail(path, 'minimum', `must be >= ${schema.minimum}`)
  if (schema.maximum !== undefined && value > schema.maximum)
    return fail(path, 'maximum', `must be <= ${schema.maximum}`)
  return undefined
}

function checkArray(schema, value, path) {
  if (schema.minItems !== undefined && value.length < schema.minItems)
    return fail(path, 'minItems', `must NOT have fewer than ${schema.minItems} items`)
  if (schema.maxItems !== undefined && value.length > schema.maxItems)
    return fail(path, 'maxItems', `must NOT have more than ${schema.maxItems} items`)
  if (schema.items === undefined) return undefined
  for (let i = 0; i < value.length; i++) {
    const found = check(schema.items, value[i], `${path}/${i}`)
    if (found !== undefined) return found
  }
  return undefined
}

function checkObject(schema, value, path) {
  for (const name of schema.required ?? []) {
    if (value[name] === undefined) return fail(path, 'required', `must have required property '${name}'`)
  }
  for (const [name, sub] of Object.entries(schema.properties ?? {})) {
    if (value[name] === undefined) continue
    const found = check(sub, value[name], `${path}/${pointer(name)}`)
    if (found !== undefined) return found
  }
  if (schema.additionalProperties === false) {
    const props = schema.properties ?? {}
    if (Object.keys(value).some((k) => !Object.hasOwn(props, k)))
      return fail(path, 'additionalProperties', 'must NOT have additional properties')
  }
  return undefined
}

// Ajv's decision for one schema node: the first error, or undefined when the value passes.
function check(schema, value, path = '') {
  if (schema.type !== undefined && !typeOk(schema.type, value))
    return fail(path, 'type', `must be ${typeNames(schema.type)}`)
  if (schema.enum !== undefined && !schema.enum.some((allowed) => equal(allowed, value)))
    return fail(path, 'enum', 'must be equal to one of the allowed values')
  if (schema.const !== undefined && !equal(schema.const, value)) return fail(path, 'const', 'must be equal to constant')
  if (typeof value === 'string') return checkString(schema, value, path)
  if (typeof value === 'number') return checkNumber(schema, value, path)
  if (Array.isArray(value)) return checkArray(schema, value, path)
  if (value !== null && typeof value === 'object') return checkObject(schema, value, path)
  return undefined
}

// Rust holds a schema in a `BTreeMap`, so it visits `properties` in key order. Rebuild the parsed schema the same way
// once, at setup, so both checks report the same first error when a body breaks two properties at once.
function canonical(schema) {
  const out = { ...schema }
  if (schema.properties) {
    out.properties = {}
    for (const key of Object.keys(schema.properties).sort()) out.properties[key] = canonical(schema.properties[key])
  }
  if (schema.items) out.items = canonical(schema.items)
  return out
}

// Route middleware like the RX-19 factories. Rust compiles the schema now and again at listen(), so the keyword
// subset has one authority; the middleware itself answers the case the lowered path did not (another middleware
// before the route, a body parser that did not run, a lane without lowering).
function validate(options) {
  const schema = options?.body
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema))
    throw new TypeError('express.validate({ body }) needs a JSON Schema object')
  const text = JSON.stringify(schema)
  validateSchema(text)
  // Both lanes check the same bytes: a non-JSON value in the schema (a function, undefined) is dropped here too.
  const compiled = canonical(JSON.parse(text))
  const mw = function validateBody(req, res, next) {
    const errors = check(compiled, req.body)
    if (errors === undefined) return next()
    res.status(400).json({ errors })
  }
  mw[NATIVE] = { kind: 'validate', text }
  return mw
}

module.exports = { validate }
