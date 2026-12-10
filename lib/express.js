// express-rs entry: real express@5 (router, req/res helpers, finalhandler) on a Rust HTTP core.
const { EventEmitter } = require('node:events')
require('./panic') // first: guards the addon before anything calls it
const express = require('express')
const { RustServer } = require('../index.js')
const { IncomingMessage } = require('./request')
const { ServerResponse } = require('./response')
const native = require('./native')

// Express's req/res methods, re-parented onto the Rust-backed facades.
const request = Object.create(IncomingMessage.prototype, Object.getOwnPropertyDescriptors(express.request))
const response = Object.create(ServerResponse.prototype, Object.getOwnPropertyDescriptors(express.response))

function createApplication() {
  const app = express()
  const own = (proto) =>
    Object.create(proto, { app: { configurable: true, enumerable: true, writable: true, value: app } })
  app.request = own(request)
  app.response = own(response)
  app.listen = listen
  return app
}

// Listening servers stay reachable until close(), like libuv handles keep http.Server alive.
const listening = new Set()

class Server extends EventEmitter {
  constructor(app) {
    super()
    this.listening = false
    this._address = null
    this._native = new RustServer()
    this._native.setFallback((handle) => dispatch(app, handle))
    native.registerNative(app, this._native)
  }
  address() {
    return this._address
  }
  // Like Node: stop accepting now; 'close' and cb fire once in-flight requests have finished.
  close(cb) {
    const wasListening = this.listening
    this.listening = false
    this._native.close()
    if (!wasListening) {
      const err = new Error('Server is not running.')
      err.code = 'ERR_SERVER_NOT_RUNNING'
      if (cb) process.nextTick(cb, err)
      return this
    }
    this._native.onDrained(() => {
      listening.delete(this)
      this.emit('close')
      if (cb) cb()
    })
    return this
  }
  closeIdleConnections() {
    this._native.closeIdleConnections()
  }
  closeAllConnections() {
    this._native.closeAllConnections()
  }
  // No idle-socket timeout (Node's default is 0, off); kept for API compatibility.
  setTimeout() {
    return this
  }
  ref() {
    this._native.setRef(true)
    return this
  }
  unref() {
    this._native.setRef(false)
    return this
  }
}

// Node's server timeouts (ms): the getter returns what was set, the setter reaches Rust.
const TIMEOUTS = { keepAliveTimeout: 5000, keepAliveTimeoutBuffer: 1000, headersTimeout: 60000, requestTimeout: 300000 }
for (const [name, initial] of Object.entries(TIMEOUTS)) {
  const key = Symbol(name)
  Object.defineProperty(Server.prototype, name, {
    get() {
      return this[key] ?? initial
    },
    set(ms) {
      this[key] = ms
      this._native.setTimeoutMs(name, Math.max(0, Math.min(Number(ms) || 0, 0xffffffff)))
    },
  })
}

function dispatch(app, handle) {
  const req = new IncomingMessage(handle)
  const res = new ServerResponse(handle, req)
  req.res = res // Express sets it too, later; the RX-07 abort path may need it first
  try {
    app(req, res)
  } catch (err) {
    if (!res.writableEnded) {
      res.statusCode = 500
      res.end()
    }
    process.nextTick(() => {
      throw err
    })
  }
}

// app.listen([port[, host]][, cb]) or app.listen({ port, host }[, cb]), like http.Server#listen.
function listen(...args) {
  const cb = typeof args.at(-1) === 'function' ? args.pop() : undefined
  let [port, host] = args
  if (port && typeof port === 'object') ({ port, host } = port)
  if (typeof host !== 'string') host = undefined
  const server = new Server(this)
  if (cb) server.once('listening', cb) // this = server, as Node and Express do
  try {
    server._address = server._native.listen(Number(port) || 0, host)
    server.listening = true
    listening.add(server)
    process.nextTick(() => server.emit('listening'))
  } catch (e) {
    server._native.close()
    const err = Object.assign(new Error(`listen ${e.message}`), {
      code: /in use/i.test(e.message) ? 'EADDRINUSE' : 'ELISTEN',
    })
    process.nextTick(() => (cb ? cb(err) : server.emit('error', err)))
  }
  return server
}

module.exports = Object.assign(createApplication, express, {
  request,
  response,
  static: native.static,
  json: native.json,
  urlencoded: native.urlencoded,
  cors: native.cors,
  compression: native.compression,
})
