// RX-33: `app.ws(path, (ws, req) => ...)`, the `express-ws` API, over Rust framing (src/ws.rs).
// Rust sends whole messages in batches (one wake per idle period, `drive` in lib/batch.js); JS sends frames in one
// `flush` call per batch. A message costs one record in each buffer: id u32 LE, kind u8, length u32 LE, payload.
const { EventEmitter } = require('node:events')
const addon = require('../index.js')
const { drive } = require('./batch')
const { scope } = require('./context')

const TEXT = 1
const BINARY = 2
const CLOSE = 8
const PING = 9
const PONG = 10
const TERMINATE = 0
const KEEP = 4 * 1024 * 1024 // the largest output buffer a hub keeps between batches
const CLOSE_TIMEOUT = 30_000 // as ws: a peer that never answers our Close frame is cut after this long

function rethrow(err) {
  throw err
}

// One server's WebSocket state: the Rust hub (its own queue and wake function, so a server in a worker isolate wakes
// its own thread), the live sockets by id, and the output buffer.
class Hub {
  constructor() {
    this.conns = new Map()
    this.out = Buffer.allocUnsafe(64 * 1024)
    this.outLen = 0
    this.inBatch = false
    this.scheduled = false
    this.queue = addon.wsInit((batch) => drive(this.queue, (b) => this.run(b), batch))
  }

  // One batch of events from Rust.
  run(buf) {
    this.inBatch = true
    try {
      for (let p = 0; p < buf.length; ) {
        const id = buf.readUInt32LE(p)
        const kind = buf[p + 4]
        const len = buf.readUInt32LE(p + 5)
        p += 9
        try {
          this.conns.get(id)?._event(kind, buf, p, len)
        } catch (err) {
          process.nextTick(rethrow, err) // a listener threw: report it, and finish the batch first
        }
        p += len
      }
    } finally {
      this.inBatch = false
      this.flush()
    }
  }

  flush() {
    this.scheduled = false
    if (!this.outLen) return
    const n = this.outLen
    this.outLen = 0
    this.queue.flush(this.out.subarray(0, n))
  }

  // Appends one record to the output buffer. The buffer grows to KEEP; a payload larger than that goes out on its own,
  // in a buffer that is not kept.
  put(id, kind, payload) {
    const n = typeof payload === 'string' ? Buffer.byteLength(payload) : payload ? payload.length : 0
    if (9 + n > this.out.length - this.outLen) {
      this.flush()
      if (9 + n > this.out.length) {
        if (9 + n > KEEP) {
          const big = Buffer.allocUnsafe(9 + n)
          record(big, 0, id, kind, payload, n)
          this.queue.flush(big)
          return
        }
        this.out = Buffer.allocUnsafe(Math.min(KEEP, Math.max(9 + n, this.out.length * 2)))
      }
    }
    this.outLen += record(this.out, this.outLen, id, kind, payload, n)
    if (!this.inBatch && !this.scheduled) {
      this.scheduled = true
      queueMicrotask(() => this.flush()) // a send from a timer or a promise: one flush for everything queued in this tick
    }
  }
}

function record(buf, at, id, kind, payload, n) {
  buf.writeUInt32LE(id, at)
  buf[at + 4] = kind
  buf.writeUInt32LE(n, at + 5)
  if (typeof payload === 'string') buf.write(payload, at + 9)
  else if (n) buf.set(payload, at + 9)
  return 9 + n
}

const bytesOf = (d) =>
  d instanceof Uint8Array
    ? d
    : ArrayBuffer.isView(d)
      ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength)
      : new Uint8Array(d)
const payloadOf = (d) => (d === undefined || typeof d === 'string' ? d : bytesOf(d))

class WebSocket extends EventEmitter {
  constructor(hub, id, req) {
    super()
    this._hub = hub
    this._id = id
    this._ctx = scope() // events run in the async context active at the handshake, as Node's socket callbacks do
    this._timer = null
    this.readyState = 1
    this.upgradeReq = req
    this.req = req
  }
  get protocol() {
    const offered = this.req.headers['sec-websocket-protocol']
    return offered ? offered.split(',')[0].trim() : ''
  }
  // Bytes queued for the peer and not yet written to its socket.
  get bufferedAmount() {
    this._hub.flush()
    return this._hub.queue.buffered(this._id)
  }
  send(data, options, cb) {
    if (typeof options === 'function') [cb, options] = [options, undefined]
    if (this.readyState !== 1) {
      if (cb) process.nextTick(cb, new Error(`WebSocket is not open: readyState ${this.readyState}`))
      return
    }
    if (typeof data === 'number') data = String(data)
    const str = typeof data === 'string'
    const binary = options?.binary ?? !str
    // A text frame takes a string or bytes as they are; a binary frame needs bytes.
    this._hub.put(this._id, binary ? BINARY : TEXT, str && binary ? Buffer.from(data) : payloadOf(data))
    if (cb) process.nextTick(cb)
  }
  ping(data) {
    this._control(PING, data)
  }
  pong(data) {
    this._control(PONG, data)
  }
  _control(kind, data) {
    const payload = payloadOf(data)
    if ((typeof payload === 'string' ? Buffer.byteLength(payload) : (payload?.length ?? 0)) > 125)
      throw new RangeError('The data size must not be greater than 125 bytes')
    if (this.readyState === 1) this._hub.put(this._id, kind, payload)
  }
  close(code, reason) {
    if (this.readyState !== 1) return
    if (
      code !== undefined &&
      !(code >= 3000 && code <= 4999) &&
      !(code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code))
    )
      throw new TypeError('First argument must be a valid error code number')
    const text = reason === undefined ? '' : String(reason)
    if (Buffer.byteLength(text) > 123) throw new SyntaxError('The message must not be greater than 123 bytes')
    this.readyState = 2
    if (code === undefined) this._hub.put(this._id, CLOSE)
    else {
      const body = Buffer.allocUnsafe(2 + Buffer.byteLength(text))
      body.writeUInt16BE(code)
      body.write(text, 2)
      this._hub.put(this._id, CLOSE, body)
    }
    this._timer = setTimeout(() => this.terminate(), CLOSE_TIMEOUT).unref()
  }
  terminate() {
    if (this.readyState === 3) return
    this.readyState = 2
    this._hub.put(this._id, TERMINATE)
  }
  // An event from Rust, in the context of the handshake.
  _event(kind, buf, p, len) {
    switch (kind) {
      case TEXT:
        return this._ctx.runInAsyncScope(this.emit, this, 'message', buf.utf8Slice(p, p + len), false)
      case BINARY:
        return this._ctx.runInAsyncScope(this.emit, this, 'message', buf.subarray(p, p + len), true)
      case PING:
        return this._ctx.runInAsyncScope(this.emit, this, 'ping', buf.subarray(p, p + len))
      case PONG:
        return this._ctx.runInAsyncScope(this.emit, this, 'pong', buf.subarray(p, p + len))
      case CLOSE:
        return this._closed(buf.readUInt16BE(p), buf.utf8Slice(p + 2, p + len))
    }
  }
  _closed(code, reason) {
    this.readyState = 3
    clearTimeout(this._timer)
    this._hub.conns.delete(this._id)
    this._ctx.runInAsyncScope(this.emit, this, 'close', code, reason)
  }
}
for (const [name, value] of Object.entries({ CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 }))
  WebSocket[name] = WebSocket.prototype[name] = value

// The handshake: Rust answers 101 and takes the connection. Null when the client has already gone.
// Throws EBADHANDSHAKE for a request that is not a valid WebSocket handshake.
function accept(req) {
  const server = req._server
  server._wsHub ??= new Hub()
  const hub = server._wsHub
  const id = req._handle.upgradeWs(hub.queue)
  req._unwatchAbort() // Rust reports no disconnect for an upgraded request
  if (id === null) return null
  const ws = new WebSocket(hub, id, req)
  hub.conns.set(id, ws)
  return ws
}

// The url a ws route lives under, for a route path and for an upgrade request: `/chat?x=1` -> `/chat/.websocket?x=1`.
function url(u) {
  const q = u.indexOf('?')
  const path = q < 0 ? u : u.slice(0, q)
  return (path.endsWith('/') ? `${path}.websocket` : `${path}/.websocket`) + (q < 0 ? '' : u.slice(q))
}

// Set on the request of a handshake: a plain GET on the same path skips the ws handlers.
const handshake = Symbol('express-rs.wsHandshake')

// The WebSocket of a handshake request, made on first use. Null: it was refused (400) or the client has gone.
function socketOf(req, res) {
  if (req.ws) return req.ws
  if (req._refused || req._gone) return null // answered already, or the client left while middleware waited
  try {
    req.ws = accept(req)
    return req.ws
  } catch (err) {
    if (err.message !== 'EBADHANDSHAKE') throw err
    res.statusCode = 400
    res.end()
    return null
  }
}

// The route path of a request as the user wrote it: `/chat/.websocket?x=1` -> `/chat?x=1`, `/.websocket?x=1` -> `/?x=1`.
function plain(u) {
  const s = u.replace(/\/?\.websocket(?=[?#]|$)/, '')
  return s === '' || s[0] === '?' || s[0] === '#' ? `/${s}` : s
}

// The first ws handler of a request answers the handshake; the user's function sees the url without the suffix, and
// the next route sees it with the suffix again.
const wrap = (fn) => (req, res, next) => {
  if (!req[handshake]) return next()
  const ws = socketOf(req, res)
  if (!ws) return
  const withSuffix = req.url
  const restore = () => {
    req.url = withSuffix
  }
  req.url = plain(withSuffix)
  try {
    return fn(ws, req, (err) => {
      restore()
      next(err)
    })
  } finally {
    restore()
  }
}

// `app.ws(path, ...handlers)` with `this` an app or a router.
function route(path, handlers) {
  if (typeof path !== 'string') throw new TypeError('ws() takes a path string')
  this.get(url(path), ...handlers.flat().map(wrap))
  const router = this.stack ? this : this.router
  router.stack.at(-1).route.ws = true // the app finds out whether it has ws routes (see `hasWs`)
  return this
}

// True when the router, or a router mounted in it, holds a ws route.
const inRouter = (router) =>
  router.stack.some(
    (l) => l.route?.ws || (l.handle?.stack && inRouter(l.handle)) || (isApp(l.handle) && hasWs(l.handle)),
  )

// Express treats a function with `handle` and `set` as an app (`router.use` takes it as it is).
const isApp = (fn) => !!(fn?.handle && fn.set)

// True when the app, or a sub-app mounted in it (`app._subApps`, see `createApplication`), has a ws route: only such an
// app answers upgrade requests itself.
const hasWs = (app) => inRouter(app.router) || !!app._subApps?.some(hasWs)

module.exports = { handshake, hasWs, isApp, route, url, WebSocket }
