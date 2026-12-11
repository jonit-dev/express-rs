// Loaded with mocha --require. supertest(app) normally wraps app in http.createServer(app),
// which a Rust-owned socket cannot be. Instead: app.listen(0) and hand supertest the URL.
// Applied to both targets, so the real-express run proves the adapter changes nothing.
const Module = require('node:module')
const supertest = require('supertest')

const open = new Set()
// Tests read `test._server.address()` (req.ip). supertest sets `_server` only for an app it listens on
// itself. Expose address() alone: supertest closes any `_server` that has a `_handle`.
const withServer = (agentLike, server) =>
  new Proxy(agentLike, {
    get(target, key, receiver) {
      const value = target[key]
      if (typeof value !== 'function' || typeof key !== 'string') return value
      return (...args) => {
        const test = value.apply(target, args)
        if (test === target) return receiver
        if (test && typeof test.expect === 'function') test._server = { address: () => server.address() }
        return test
      }
    },
  })

function toUrl(app) {
  if (typeof app !== 'function' || typeof app.handle !== 'function' || typeof app.listen !== 'function') return app
  // no host: Node binds synchronously on :: (dual-stack), so address() is ready now
  const server = app.listen(0)
  open.add(server)
  return { url: `http://127.0.0.1:${server.address().port}`, server }
}

const wrap = (make, app, options) => {
  const target = toUrl(app)
  return target === app ? make(app, options) : withServer(make(target.url, options), target.server)
}
const shim = (app, options) => wrap(supertest, app, options)
Object.assign(shim, supertest)
shim.agent = (app, options) => wrap(supertest.agent, app, options)

const load = Module._load
Module._load = function (request, ...rest) {
  return request === 'supertest' ? shim : load.call(this, request, ...rest)
}

exports.mochaHooks = {
  afterEach(done) {
    const servers = [...open]
    open.clear()
    let left = servers.length
    if (!left) return done()
    for (const s of servers) s.close(() => --left || done())
  },
}
