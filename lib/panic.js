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
  // Fixed arity, not `...args` + apply: every native call (about 20 per request) passes through here. The widest
  // export (`reply`) takes 4 arguments; napi reads a missing one and an undefined one the same way.
  return function (a, b, c, d) {
    try {
      return fn.call(this, a, b, c, d)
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
  const classes = [native.Request, native.RustServer, native.UvServer].filter(Boolean) // UvServer: unix only
  for (const [name, value] of Object.entries(native)) {
    if (typeof value !== 'function' || classes.includes(value) || name === 'takePanic') continue
    native[name] = guard(value)
  }
  for (const cls of classes) guardPrototype(cls.prototype)
}
