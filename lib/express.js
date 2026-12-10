'use strict'
// express-rs entry: real express@5 (router, req/res helpers, finalhandler) on a Rust HTTP core.
const { EventEmitter } = require('node:events')
const express = require('express')
const { RustServer } = require('../index.js')
const { IncomingMessage } = require('./request')
const { ServerResponse } = require('./response')

// Express's req/res methods, re-parented onto the Rust-backed facades.
const request = Object.create(IncomingMessage.prototype, Object.getOwnPropertyDescriptors(express.request))
const response = Object.create(ServerResponse.prototype, Object.getOwnPropertyDescriptors(express.response))

function createApplication() {
  const app = express()
  const own = (proto) => Object.create(proto, { app: { configurable: true, enumerable: true, writable: true, value: app } })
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
  }
  address() {
    return this._address
  }
  close(cb) {
    this._native.close()
    listening.delete(this)
    const wasListening = this.listening
    this.listening = false
    process.nextTick(() => {
      if (!wasListening) {
        const err = new Error('Server is not running.')
        err.code = 'ERR_SERVER_NOT_RUNNING'
        return cb ? cb(err) : undefined
      }
      this.emit('close')
      if (cb) cb()
    })
    return this
  }
  // Node servers expose these; there is no socket-level state to tune here.
  setTimeout() {
    return this
  }
  ref() {
    return this
  }
  unref() {
    return this
  }
}

function dispatch(app, handle) {
  const req = new IncomingMessage(handle)
  const res = new ServerResponse(handle, req)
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
  if (cb) server.once('listening', () => cb())
  try {
    const bound = server._native.listen(Number(port) || 0, host)
    const address = host ?? '::'
    server._address = { address, family: address.includes(':') ? 'IPv6' : 'IPv4', port: bound }
    server.listening = true
    listening.add(server)
    process.nextTick(() => server.emit('listening'))
  } catch (e) {
    server._native.close()
    const err = Object.assign(new Error(`listen ${e.message}`), { code: /in use/i.test(e.message) ? 'EADDRINUSE' : 'ELISTEN' })
    process.nextTick(() => (cb ? cb(err) : server.emit('error', err)))
  }
  return server
}

module.exports = Object.assign(createApplication, express, { request, response })
