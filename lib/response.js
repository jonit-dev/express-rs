// Node http.ServerResponse facade. Buffers the body and hands it to Rust once on end().
// ponytail: no streaming; res.write() chunks are sent together at end(). Stream through a Rust channel if SSE is needed.
const { EventEmitter } = require('node:events')
const { OutgoingMessage, STATUS_CODES, validateHeaderName, validateHeaderValue } = require('node:http')

// Node's own header slot. Libraries such as `cookies` call OutgoingMessage.prototype.setHeader
// on the response directly, so headers must live where Node's methods look for them.
const kOutHeaders =
  Object.getOwnPropertySymbols(new OutgoingMessage()).find((s) => s.description === 'kOutHeaders') ??
  Symbol('kOutHeaders')

function headersSentError(action) {
  const err = new Error(`Cannot ${action} headers after they are sent to the client`)
  err.code = 'ERR_HTTP_HEADERS_SENT'
  return err
}

class ServerResponse extends EventEmitter {
  constructor(handle, req) {
    super()
    this._handle = handle
    this.req = req
    this.statusCode = 200
    this.statusMessage = undefined
    this.headersSent = false
    this.finished = false
    this.writableEnded = false
    this.writableFinished = false
    this.sendDate = true
    this[kOutHeaders] = null
    this._chunks = []
  }
  get socket() {
    return this.req.socket
  }
  get connection() {
    return this.req.socket
  }
  get writable() {
    return !this.writableEnded
  }
  setHeader(name, value) {
    if (this.headersSent) throw headersSentError('set')
    // Node's own checks. They also keep the `name:value\n` wire format to Rust injection-safe.
    validateHeaderName(name)
    validateHeaderValue(name, value)
    this[kOutHeaders] ??= Object.create(null)
    this[kOutHeaders][name.toLowerCase()] = [name, value]
    return this
  }
  appendHeader(name, value) {
    const prev = this.getHeader(name)
    return this.setHeader(name, prev === undefined ? value : [].concat(prev, value))
  }
  getHeader(name) {
    return this[kOutHeaders]?.[name.toLowerCase()]?.[1]
  }
  getHeaders() {
    const out = Object.create(null)
    for (const k in this[kOutHeaders]) out[k] = this[kOutHeaders][k][1]
    return out
  }
  getHeaderNames() {
    return Object.keys(this[kOutHeaders] ?? {})
  }
  hasHeader(name) {
    return this[kOutHeaders] != null && name.toLowerCase() in this[kOutHeaders]
  }
  removeHeader(name) {
    if (this.headersSent) throw headersSentError('remove')
    if (this[kOutHeaders]) delete this[kOutHeaders][name.toLowerCase()]
  }
  // Node calls this from write()/end(); on-headers (express-session, morgan) hooks writeHead.
  _implicitHeader() {
    this.writeHead(this.statusCode)
  }
  // Read by Node's OutgoingMessage.prototype.setHeader when a library calls it on us. Strict, as Node's default.
  _isLenientHeaderValidation() {
    return false
  }
  get _header() {
    return this.headersSent ? true : null
  }
  writeHead(statusCode, reason, headers) {
    if (this.headersSent) throw headersSentError('write')
    if (typeof reason !== 'string') headers = reason
    else this.statusMessage = reason
    this.statusCode = statusCode
    if (Array.isArray(headers)) {
      for (let i = 0; i < headers.length; i += 2) this.appendHeader(headers[i], headers[i + 1])
    } else if (headers) {
      for (const k of Object.keys(headers)) this.setHeader(k, headers[k])
    }
    this.headersSent = true
    return this
  }
  flushHeaders() {
    this.headersSent = true
  }
  write(chunk, encoding, cb) {
    if (typeof encoding === 'function') [cb, encoding] = [encoding, undefined]
    if (this._gone || this._handle.clientGone) return false // Node: writes after a disconnect go nowhere
    if (this.writableEnded) {
      const err = new Error('write after end')
      err.code = 'ERR_STREAM_WRITE_AFTER_END'
      process.nextTick(() => (cb ? cb(err) : this.emit('error', err)))
      return false
    }
    if (!this.headersSent) this._implicitHeader()
    if (chunk != null && chunk.length !== 0)
      this._chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, encoding) : chunk)
    if (cb) process.nextTick(cb)
    return true
  }
  end(chunk, encoding, cb) {
    if (typeof chunk === 'function') [cb, chunk] = [chunk, undefined]
    else if (typeof encoding === 'function') [cb, encoding] = [encoding, undefined]
    if (this.writableEnded) {
      if (cb) process.nextTick(cb)
      return this
    }
    if (this._gone) {
      this.writableEnded = this.finished = true // 'close' already fired; nothing to send
      return this
    }
    if (!this.headersSent) this._implicitHeader()
    const body = this._takeBody(chunk, encoding)
    const head = this._serializeHeaders()
    this.headersSent = this.finished = this.writableEnded = true
    this._handle.reply(this.statusCode, head, body, this._rxCompress === true)
    process.nextTick(() => {
      this.writableFinished = true
      this.emit('prefinish')
      this.emit('finish')
      if (cb) cb()
      this.emit('close')
      this.req.emit('close')
    })
    return this
  }
}
// RX-07: a res 'close' listener also asks Rust to report a disconnect.
ServerResponse.prototype.on = function on(event, fn) {
  if (event === 'close') this.req._watchAbort()
  return EventEmitter.prototype.on.call(this, event, fn)
}
ServerResponse.prototype.addListener = ServerResponse.prototype.on

// The client left before end(): 'close' with writableFinished === false, as Node does.
ServerResponse.prototype._clientGone = function _clientGone() {
  if (this.writableEnded) return
  this._gone = true
  this.destroyed = true
  this.emit('close')
}

// Fast path: a lone utf8 string body goes to Rust without a Buffer copy.
ServerResponse.prototype._takeBody = function _takeBody(chunk, encoding) {
  const utf8 = !encoding || encoding === 'utf8' || encoding === 'utf-8'
  if (this._chunks.length === 0 && typeof chunk === 'string' && utf8) return chunk
  if (chunk != null) this.write(chunk, encoding)
  return this._chunks.length === 1 ? this._chunks[0] : Buffer.concat(this._chunks)
}

// `name:value\n` lines. Re-validates the exact strings sent: a value can change after setHeader.
ServerResponse.prototype._serializeHeaders = function _serializeHeaders() {
  let head = ''
  const hdrs = this[kOutHeaders]
  for (const k in hdrs) {
    const [name, value] = hdrs[k]
    for (const v of Array.isArray(value) ? value : [value]) {
      const str = String(v)
      validateHeaderValue(name, str)
      head += `${name}:${str}\n`
    }
  }
  return head
}

ServerResponse.prototype.STATUS_CODES = STATUS_CODES

module.exports = { ServerResponse }
