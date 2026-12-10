'use strict'
// Loaded with mocha --require. supertest(app) normally wraps app in http.createServer(app),
// which a Rust-owned socket cannot be. Instead: app.listen(0) and hand supertest the URL.
// Applied to both targets, so the real-express run proves the adapter changes nothing.
const Module = require('node:module')
const supertest = require('supertest')

const open = new Set()

function toUrl(app) {
  if (typeof app !== 'function' || typeof app.handle !== 'function' || typeof app.listen !== 'function') return app
  // no host: Node binds synchronously on :: (dual-stack), so address() is ready now
  const server = app.listen(0)
  open.add(server)
  return `http://127.0.0.1:${server.address().port}`
}

const shim = (app, options) => supertest(toUrl(app), options)
Object.assign(shim, supertest)
shim.agent = (app, options) => supertest.agent(toUrl(app), options)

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
