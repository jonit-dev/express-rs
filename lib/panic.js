// RX-11: every Rust export uses #[napi(catch_unwind)], so a panic is a JS Error, not an abort.
// napi codes it 'GenericFailure' (the same as any ordinary native error), so each export is
// wrapped here: when Rust says this thread just panicked, the Error gets code 'ERR_RX_PANIC'.
// Patched in place on the addon, so any caller of index.js sees it. Require this first.
const native = require('../index.js')

const WRAPPED = Symbol.for('express-rs.panic-guard')

function recode(err) {
  if (native.takePanic() && err instanceof Error) err.code = 'ERR_RX_PANIC'
  return err
}

function guard(fn) {
  return function (...args) {
    try {
      return fn.apply(this, args)
    } catch (err) {
      throw recode(err)
    }
  }
}

function guardPrototype(proto) {
  for (const [key, desc] of Object.entries(Object.getOwnPropertyDescriptors(proto))) {
    if (key === 'constructor') continue
    if (desc.value) desc.value = guard(desc.value)
    if (desc.get) desc.get = guard(desc.get)
    Object.defineProperty(proto, key, desc)
  }
}

if (!native[WRAPPED]) {
  native[WRAPPED] = true
  // napi-rs exports classes in PascalCase and functions in camelCase: a new class is guarded with no list to update.
  for (const [name, value] of Object.entries(native)) {
    if (typeof value !== 'function' || name === 'takePanic') continue
    if (/^[A-Z]/.test(name)) guardPrototype(value.prototype)
    else native[name] = guard(value)
  }
}
