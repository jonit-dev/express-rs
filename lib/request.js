// Node http.IncomingMessage facade over the Rust request handle. Every field is read lazily.
const { Readable } = require('node:stream')
const { EventEmitter } = require('node:events')

class Socket extends EventEmitter {
  constructor(handle, req) {
    super()
    this._handle = handle
    this._req = req
    this._watching = false
    this.destroyed = false
  }
  get readable() {
    return !this.destroyed && !this._handle.clientGone
  }
  get writable() {
    return this.readable
  }
  // on-finished and friends listen for 'close'/'error'; only then ask Rust to report a client abort.
  on(event, fn) {
    if ((event === 'close' || event === 'error') && !this._watching) {
      this._watching = true
      this._handle.onAbort(() => this._abort())
    }
    return super.on(event, fn)
  }
  _abort() {
    if (this.destroyed) return
    this.destroy()
    this._req?._markAborted()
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
  address() {
    return {}
  }
  destroy() {
    if (this.destroyed) return this
    this.destroyed = true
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

// Traps that need the full header set: run materialize() first, then the default behavior.
const MATERIALIZING_TRAPS = ['set', 'deleteProperty', 'defineProperty', 'ownKeys', 'getOwnPropertyDescriptor']

// Reads single headers from Rust on demand; materializes the full set only on enumeration or write.
function lazyHeaders(handle) {
  const target = {}
  const seen = new Map()
  let full = false
  const materialize = () => {
    if (full) return
    full = true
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
    if (!seen.has(k)) seen.set(k, handle.header(k) ?? undefined)
    return seen.get(k)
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
  return new Proxy(target, traps)
}

class IncomingMessage extends Readable {
  constructor(handle) {
    super()
    this._handle = handle
    this.method = handle.method
    this.url = handle.url
    this.complete = false
    this.aborted = false
    this.upgrade = false
    this._reading = false
  }
  get headers() {
    this._headers ??= lazyHeaders(this._handle)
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
    return this._handle.httpVersion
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
    this._buf = null
    this.complete = true
    this.readable = false
  }
  _read() {
    if (this._reading) return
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
    this._handle.readBody((err, chunk) => {
      if (err) {
        this.aborted = true
        this.emit('aborted')
        this.destroy(err)
      } else if (chunk === null) {
        this.complete = true
        this.push(null)
      } else {
        this.push(chunk)
      }
    })
  }
}

Socket.prototype.addListener = Socket.prototype.on

module.exports = { IncomingMessage, Socket }
