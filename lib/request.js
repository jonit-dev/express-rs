// Node http.IncomingMessage facade over the Rust request handle. Every field is read lazily.
const { Readable } = require('node:stream')
const { EventEmitter } = require('node:events')
const { bind } = require('./context')

class Socket extends EventEmitter {
  constructor(handle, req) {
    super()
    this._handle = handle
    this._req = req
    this._watching = false
    this.destroyed = req._gone === true // built after a disconnect: already closed
  }
  get readable() {
    return !this.destroyed && !this._handle.clientGone
  }
  get writable() {
    return this.readable
  }
  // on-finished and friends listen for 'close'/'error'; only then ask Rust to report a client abort.
  on(event, fn) {
    if (event === 'close' || event === 'error') this._req._watchAbort()
    return super.on(event, fn)
  }
  // The peer closed the connection: mark it, without asking Rust to reset it again.
  _peerClosed() {
    if (this.destroyed) return
    this.destroyed = true
    this.emit('close', true)
  }
  get remoteAddress() {
    this._remoteAddress ??= this._handle.remoteAddress
    return this._remoteAddress
  }
  get remotePort() {
    return this._handle.remotePort
  }
  get remoteFamily() {
    return this.remoteAddress.includes(':') ? 'IPv6' : 'IPv4'
  }
  get encrypted() {
    const enc = this._req._server ? this._req._server._tls : this._handle.encrypted
    return enc ? true : undefined
  }
  address() {
    return {}
  }
  destroy() {
    if (this.destroyed) return this
    this.destroyed = true
    this._req._unwatchAbort()
    this._handle.destroy()
    return this
  }
  setTimeout() {
    return this
  }
  setNoDelay() {
    return this
  }
  setKeepAlive() {
    return this
  }
}

// Node joins repeated request headers: set-cookie as an array, cookie with "; ", the rest with ", ".
function addHeader(target, k, v) {
  const has = Object.hasOwn(target, k)
  // The common case, a plain name seen once: a plain store (defineProperty is slow, and `__proto__` needs it).
  if (!has && k !== 'set-cookie' && k !== '__proto__') {
    target[k] = v
    return
  }
  let value = v
  if (k === 'set-cookie') value = [...(has ? target[k] : []), v]
  else if (has) value = `${target[k]}${k === 'cookie' ? '; ' : ', '}${v}`
  Object.defineProperty(target, k, { value, writable: true, enumerable: true, configurable: true })
}

// Traps that need the full header set: run materialize() first, then the default behavior.
const MATERIALIZING_TRAPS = ['set', 'deleteProperty', 'defineProperty', 'ownKeys', 'getOwnPropertyDescriptor']

// Distinct headers read one by one (one FFI call each) before the whole set is read in one call.
const SINGLE_READS = 0

// Reads single headers from Rust on demand; materializes the full set only on enumeration or write.
function lazyHeaders(handle, owner) {
  const target = {}
  const seen = new Map()
  let full = false
  const materialize = () => {
    if (full) return
    full = true
    if (owner._headers === proxy) owner._headers = target // later reads of req.headers skip the Proxy
    const flat = handle.headers()
    for (let i = 0; i < flat.length; i += 2) addHeader(target, flat[i], flat[i + 1])
  }
  // undefined = "ask the target": not a lazily readable header name.
  const one = (k) => {
    if (full || typeof k !== 'string') return undefined
    if (k === 'set-cookie') {
      materialize()
      return undefined
    }
    if (k !== k.toLowerCase()) return undefined
    if (seen.has(k)) return seen.get(k)
    // A stack that reads many headers (helmet, cors, cookie-parser, morgan: about 12) is cheaper with one flat read.
    if (seen.size >= SINGLE_READS) {
      materialize()
      return undefined
    }
    const v = handle.header(k) ?? undefined
    seen.set(k, v)
    return v
  }
  const traps = {
    // A request header wins over an Object.prototype name (e.g. a "constructor" header), as in Node.
    get: (t, k) => one(k) ?? Reflect.get(t, k),
    has: (t, k) => one(k) !== undefined || Reflect.has(t, k),
  }
  for (const name of MATERIALIZING_TRAPS) {
    traps[name] = (...args) => {
      materialize()
      return Reflect[name](...args)
    }
  }
  const proxy = new Proxy(target, traps)
  return proxy
}

// RX-20 AC-3: a Readable whose stream state is built on first stream use (on('data'), pipe,
// read, destroy, ...), not per request: a route that never touches the body pays for no stream.
// Defers EventEmitter's `_events` object allocation until the first listener is attached.
function LazyReadable() {
  this._events = undefined
  this._eventsCount = 0
  this._maxListeners = undefined
}
LazyReadable.prototype = Readable.prototype
function ownState(stream, state) {
  Object.defineProperty(stream, '_readableState', {
    value: state,
    writable: true,
    enumerable: true,
    configurable: true,
  })
  return state
}

class IncomingMessage extends LazyReadable {
  constructor(handle) {
    super()
    this._handle = handle
    this.method = handle.method
    this.url = handle.url
    this.complete = false
    this.aborted = false
    this.upgrade = false
    this._watching = false
    this._gone = false
    this._reading = false
    this._server = null
    this._abortId = 0
    this._httpVersion = null
  }
  get headers() {
    this._headers ??= lazyHeaders(this._handle, this)
    return this._headers
  }
  set headers(v) {
    this._headers = v
  }
  get rawHeaders() {
    return this._handle.headers()
  }
  get trailers() {
    return {}
  }
  get httpVersion() {
    this._httpVersion ??= this._handle.httpVersion
    return this._httpVersion
  }
  get httpVersionMajor() {
    return Number(this.httpVersion[0])
  }
  get httpVersionMinor() {
    return Number(this.httpVersion[2])
  }
  get socket() {
    this._socket ??= new Socket(this._handle, this)
    return this._socket
  }
  set socket(v) {
    this._socket = v
  }
  get connection() {
    return this.socket
  }
  setTimeout() {
    return this
  }
  // RX-07: the first close/aborted listener (on req, res or the socket) asks Rust, once, to report
  // a disconnect. A request nobody watches creates no callback (rule 2: lazy FFI).
  on(event, fn) {
    if (event === 'close' || event === 'aborted') this._watchAbort()
    return super.on(event, fn)
  }
  eventNames() {
    return this._eventsCount === 0 ? [] : EventEmitter.prototype.eventNames.call(this)
  }
  _watchAbort() {
    if (this._watching || this._gone || this.res?._sent) return
    this._watching = true
    if (!this._server) return
    const id = this._server._watchAbort(this)
    this._abortId = id
    const state = this._handle.watchAbort(id)
    if (state !== 0) {
      this._unwatchAbort()
      if (state === 1) setImmediate(() => this._clientGone())
    }
  }
  _unwatchAbort() {
    if (this._abortId) {
      this._server?._unwatchAbort(this._abortId)
      this._abortId = 0
    }
  }
  // Node 24 order: req 'aborted', (req destroyed), res 'close', then req 'close'. The ECONNRESET
  // error is emitted only when someone listens for it, as Node's IncomingMessage does.
  _clientGone() {
    this._unwatchAbort()
    const res = this.res
    if (this._gone || res?._sent) return
    this._gone = true
    // First, so a throwing listener cannot leave hyper waiting for a reply that never comes (seen
    // mid-upload; it would also hold server.close() open).
    this._handle.destroy()
    // Before any listener runs: a res.end() inside one must send nothing.
    if (res) res._gone = res.destroyed = true
    this._socket?._peerClosed()
    // A body a native parser already consumed is finished, as body-parser leaves it.
    this._abortOnDestroy = !this._consumed && (!this.readableEnded || !this.complete)
    this.destroy(this._abortOnDestroy && this.listenerCount('error') > 0 ? connReset() : undefined)
    res?._clientGone()
  }
  // Node emits 'aborted' from _destroy, so req.destroyed is already true inside the listener.
  _destroy(err, cb) {
    this._handle.discardBody() // stops the body reader task and releases its JS callback
    if (this._abortOnDestroy) {
      this._abortOnDestroy = false
      this.aborted = true
      this.emit('aborted')
    }
    cb(err)
  }
  _markAborted() {
    if (this.complete) return
    this.aborted = true
    this.emit('aborted')
  }
  // The body Rust read in full before dispatch (RX-03 body stage), or null when it streams.
  _buffered() {
    if (this._buf === undefined) this._buf = this._handle.takeBody() ?? null
    return this._buf
  }
  // A native parser used the buffered body. Leave the request as body-parser does: on-finished's
  // isFinished() is true at once, so any later parser (ours or npm body-parser) skips it.
  _consumeBuffered() {
    this._consumed = true
    this._buf = null
    this.complete = true
    this.readable = false
  }
  _read() {
    if (this._reading) return this._handle.pullBody() // RX-08: Rust reads the next frame only now
    this._reading = true
    const buffered = this._buffered()
    this._buf = null // the stream now owns these bytes: no parser may read them again
    if (buffered) {
      this.complete = true
      if (buffered.length) this.push(buffered)
      this.push(null)
      return
    }
    if (this._handle.bodyEmpty) {
      this.complete = true
      this.push(null)
      return
    }
    this._handle.readBody(
      bind((err, chunk) => {
        if (err) {
          this._clientGone()
        } else if (chunk === null) {
          this.complete = true
          this.push(null)
        } else {
          this.push(chunk)
        }
      }),
    )
  }
}

Object.defineProperty(IncomingMessage.prototype, '_readableState', {
  configurable: true,
  get() {
    // Only a request builds its state. A read on a prototype (app.request.readable) must not leave
    // one shared state there for every later request to inherit (agy RX-20 gate).
    if (!Object.hasOwn(this, '_handle')) return undefined
    return ownState(this, new Readable.ReadableState(undefined, this, false))
  },
  set(state) {
    ownState(this, state)
  },
})

Socket.prototype.addListener = Socket.prototype.on

IncomingMessage.prototype.addListener = IncomingMessage.prototype.on

function connReset() {
  const err = new Error('aborted')
  err.code = 'ECONNRESET'
  return err
}

module.exports = { IncomingMessage, Socket }
