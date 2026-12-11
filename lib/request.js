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
  // No FFI call. `destroyed` already tracks the peer: seeded from the request (`_gone`, set by the disconnect path)
  // and set by _peerClosed() when Rust reports it, so a watcher sees the same answer without asking Rust again.
  // on-finished asks this twice per request ("is the message finished"), morgan and body-parser through it.
  get readable() {
    return !this.destroyed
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
    if (this._encrypted !== undefined) return this._encrypted
    const enc = this._req._server ? this._req._server._tls : this._handle.encrypted
    return enc ? true : undefined
  }
  // Express's own tests assign req.socket.encrypted to fake a TLS socket.
  set encrypted(value) {
    this._encrypted = value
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
  let value = v
  if (k === 'set-cookie') value = [...(has ? target[k] : []), v]
  else if (has) value = `${target[k]}${k === 'cookie' ? '; ' : ', '}${v}`
  Object.defineProperty(target, k, { value, writable: true, enumerable: true, configurable: true })
}

// RX-27: FNV-1a over the lower-case name; `name_bits` in src/request.rs is the same function.
function nameHash(name) {
  let h = 0x811c9dc5
  for (let i = 0; i < name.length; i++) h = Math.imul(h ^ name.charCodeAt(i), 0x01000193)
  return h >>> 0
}

const bitSet = (lo, hi, bit) => ((bit < 32 ? lo >>> bit : hi >>> (bit - 32)) & 1) === 1

// True when Rust's header-name bloom (two int32 halves, from the dispatch arguments) proves `name` is not a request
// header: no FFI call needed. Without a bloom nothing is proven.
function absent(lo, hi, h) {
  if (lo === undefined) return false
  return !(bitSet(lo, hi, h & 63) && bitSet(lo, hi, h >>> 26))
}

// One handler per request. The traps themselves are shared across requests.
class HeaderView {
  constructor(handle, lo, hi) {
    this.handle = handle
    this.lo = lo
    this.hi = hi
    this.seen = new Map()
    this.full = false
  }
  materialize(target) {
    if (this.full) return
    this.full = true
    const flat = this.handle.headers()
    for (let i = 0; i < flat.length; i += 2) addHeader(target, flat[i], flat[i + 1])
  }
  one(target, k) {
    if (this.full || typeof k !== 'string' || k !== k.toLowerCase()) return undefined
    if (this.seen.has(k)) return this.seen.get(k)
    if (absent(this.lo, this.hi, nameHash(k))) return undefined
    if (k === 'set-cookie') {
      this.materialize(target)
      return undefined
    }
    const value = this.handle.header(k) ?? undefined
    this.seen.set(k, value)
    return value
  }
  // A header wins over a matching Object.prototype name, as in Node.
  get(target, k) {
    return this.one(target, k) ?? Reflect.get(target, k)
  }
  has(target, k) {
    return this.one(target, k) !== undefined || Reflect.has(target, k)
  }
}

// Populate the target before a write, enumeration or object integrity check.
for (const name of [
  'set',
  'deleteProperty',
  'defineProperty',
  'ownKeys',
  'getOwnPropertyDescriptor',
  'preventExtensions',
]) {
  HeaderView.prototype[name] = function (...args) {
    this.materialize(args[0])
    return Reflect[name](...args)
  }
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

// RX-27: Rust passes the head word, the url and the header bloom as dispatch arguments (`Request::head_word` in
// src/request.rs): bits 0-7 index METHODS (255: read the `method` getter), bit 8 is set when Rust buffered the body,
// bits 9-10 index VERSIONS, bit 11 is set when the request carries a validator header.
const METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS']
const VERSIONS = ['1.1', '1.0', '2.0']
const HAS_VALIDATOR = 1 << 11
const LENGTH = nameHash('content-length')
const TRANSFER = nameHash('transfer-encoding')

class IncomingMessage extends LazyReadable {
  constructor(handle, word, url, lo, hi) {
    super()
    this._handle = handle
    this._validators = (word & HAS_VALIDATOR) !== 0
    this.method = METHODS[word & 255] ?? handle.method
    this._buf = (word & 256) === 0 ? null : undefined // null: no buffered body, so takeBody needs no FFI call
    this.url = url
    this._bl = lo
    this._bh = hi
    this.complete = false
    this.aborted = false
    this.upgrade = false
    this._watching = false
    this._gone = false
    this._reading = false
    this._server = null
    this._abortId = 0
    this._httpVersion = VERSIONS[(word >> 9) & 3]
  }
  get headers() {
    if (this._headers == null) {
      this._headerView = new HeaderView(this._handle, this._bl, this._bh)
      this._headers = new Proxy({}, this._headerView)
    }
    return this._headers
  }
  set headers(v) {
    this._headerView = undefined
    this._headers = v
  }
  // RX-29: true while Rust still holds the request's real headers and saw no validator (If-None-Match, If-Modified-Since):
  // the request cannot be fresh. False once JS replaced, enumerated or wrote `req.headers`. The flag rides the dispatch
  // head word (RX-29 follow-up), so this is no FFI call: `Request::conditional` is not asked at all on the hot path.
  get _noValidators() {
    if (this._handle == null || this._validators) return false
    return this._headers === undefined || this._headerView?.full === false
  }
  get _customHeaders() {
    return Object.hasOwn(this, 'headers') || Object.hasOwn(Object.getPrototypeOf(this), 'headers')
  }
  // body-parser can decline without constructing headers or a socket on a live, untouched request.
  get _unframed() {
    return (
      absent(this._bl, this._bh, LENGTH) &&
      absent(this._bl, this._bh, TRANSFER) &&
      !this.complete &&
      !this.upgrade &&
      !this._gone &&
      this._socket === undefined &&
      (this._headers === undefined || this._headerView?.full === false) &&
      !this._customHeaders &&
      !Object.hasOwn(this, 'socket') &&
      !Object.hasOwn(Object.getPrototypeOf(this), 'socket') &&
      !this.finished &&
      !this.writableEnded
    )
  }
  get rawHeaders() {
    return this._handle.headers()
  }
  get trailers() {
    return {}
  }
  get httpVersion() {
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
    this.complete = true // `readable` reads _consumed: no stream state is built for this flag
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

// A request a native parser consumed reads as not readable without building its stream state (RX-30).
const readable = Object.getOwnPropertyDescriptor(Readable.prototype, 'readable')
Object.defineProperty(IncomingMessage.prototype, 'readable', {
  configurable: true,
  enumerable: true,
  get() {
    return this._consumed === true ? false : readable.get.call(this)
  },
  set(value) {
    readable.set.call(this, value)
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
