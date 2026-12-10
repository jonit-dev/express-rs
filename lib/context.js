// Rust calls JS through threadsafe functions, which start with an empty async context. Node's own
// socket callbacks run in the context that was active when the resource was created: capture it.
const { AsyncResource } = require('node:async_hooks')

const NAME = 'HTTPINCOMINGMESSAGE'

// A scope that runs callbacks in the context active now (one per server, made inside listen()).
const scope = () => new AsyncResource(NAME, { requireManualDestroy: true })

// fn, run later in the context active now. No store anywhere: nothing visible changes.
function bind(fn) {
  const r = scope()
  return (...args) => r.runInAsyncScope(fn, undefined, ...args)
}

module.exports = { bind, scope }
