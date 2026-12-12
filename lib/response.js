// Node http.ServerResponse facade. `res.end(body)` hands the body to Rust once. Writes in the same
// tick as end() join that body; a later write (or flushHeaders) streams through a Rust channel (RX-08).
const { EventEmitter } = require('node:events')
const { queueReply } = require('./batch')
const { bind } = require('./context')
const { etag, WEAK_MARK, STRONG_MARK } = require('./etag')
const { OutgoingMessage, STATUS_CODES, validateHeaderName, validateHeaderValue } = require('node:http')

// Node's own header slot. Libraries such as `cookies` call OutgoingMessage.prototype.setHeader
// on the response directly, so headers must live where Node's methods look for them.
const kOutHeaders =
  Object.getOwnPropertySymbols(new OutgoingMessage()).find((s) => s.description === 'kOutHeaders') ??
  Symbol('kOutHeaders')

// Same as the Rust queue limit (src/stream.rs HIGH_WATER).
const HIGH_WATER = 64 * 1024

function headersSentError(action) {
  const err = new Error(`Cannot ${action} headers after they are sent to the client`)
  err.code = 'ERR_HTTP_HEADERS_SENT'
  return err
}

function LazyEmitter() {
  this._events = undefined
  this._eventsCount = 0
  this._maxListeners = undefined
}
LazyEmitter.prototype = EventEmitter.prototype

class ServerResponse extends LazyEmitter {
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
    this._chunks = null
    this._pending = 0
    this._etagEntity = undefined // RX-29: the body whose ETag is still a marker in the headers
  }
  get writableNeedDrain() {
    return this._needDrain === true
  }
  get writableHighWaterMark() {
    return HIGH_WATER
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
  // A header whose name and value this package built itself: no validation, no case lookup (lib/json.js).
  _setTrusted(name, lower, value) {
    this[kOutHeaders] ??= Object.create(null)
    this[kOutHeaders][lower] = [name, value]
  }
  appendHeader(name, value) {
    const prev = this.getHeader(name)
    return this.setHeader(name, prev === undefined ? value : [].concat(prev, value))
  }
  // Express-rs: a block of headers some layer sets on every request with the same values (`lib/native.js helmet()`).
  // `lines` maps the lower-case name to its `name:value\n` line, `names` to `[name, value]`: the reply appends the
  // lines it did not set, and the header getters answer from them as if `setHeader` had stored them.
  _useHeaderBlock(block) {
    // Helmet runs here in middleware order. Only writes after this layer take precedence.
    const headers = this[kOutHeaders]
    for (const k in headers) if (block.names.has(k)) delete headers[k]
    if (this._blockDropped) {
      for (const k of this._blockDropped) if (block.names.has(k)) this._blockDropped.delete(k)
    }
    const prev = this._headerBlock
    if (prev === undefined) {
      this._headerBlock = block
      return
    }
    // A second block (two helmet layers) layers over the first: its headers win, the rest of the first stays.
    const lines = new Map(prev.lines)
    const names = new Map(prev.names)
    for (const [lower, line] of block.lines) lines.set(lower, line)
    for (const [lower, entry] of block.names) names.set(lower, entry)
    this._headerBlock = { lines, names }
  }
  // undefined when this response did not opt into a block, or when the block has no such header.
  _blockHeader(lower) {
    const block = this._headerBlock
    if (block === undefined || this._blockDropped?.has(lower)) return undefined
    return block.names.get(lower)
  }
  getHeader(name) {
    const lower = name.toLowerCase()
    if (this._etagEntity !== undefined && lower === 'etag') this._resolveEtag()
    return this[kOutHeaders]?.[lower]?.[1] ?? this._blockHeader(lower)?.[1]
  }
  getHeaders() {
    if (this._etagEntity !== undefined) this._resolveEtag()
    const out = Object.create(null)
    for (const k in this[kOutHeaders]) out[k] = this[kOutHeaders][k][1]
    const block = this._headerBlock
    if (block !== undefined) {
      for (const [lower, entry] of block.names)
        if (out[lower] === undefined && !this._blockDropped?.has(lower)) out[lower] = entry[1]
    }
    return out
  }
  getHeaderNames() {
    const names = Object.keys(this[kOutHeaders] ?? {})
    const block = this._headerBlock
    if (block !== undefined) {
      for (const lower of block.names.keys())
        if (!names.includes(lower) && !this._blockDropped?.has(lower)) names.push(lower)
    }
    return names
  }
  hasHeader(name) {
    const lower = name.toLowerCase()
    if (this[kOutHeaders] != null && lower in this[kOutHeaders]) return true
    return this._blockHeader(lower) !== undefined
  }
  removeHeader(name) {
    if (this.headersSent) throw headersSentError('remove')
    const lower = name.toLowerCase()
    if (this[kOutHeaders]) delete this[kOutHeaders][lower]
    // A header the block would add: remember the removal, and drop it from the reply (`_serializeHeaders`).
    if (this._headerBlock?.names.has(lower)) {
      this._blockDropped ??= new Set()
      this._blockDropped.add(lower)
    }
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
    if (!this.headersSent) this._implicitHeader()
    if (!this.writableEnded) startStream(this)
  }
  write(chunk, encoding, cb) {
    if (typeof encoding === 'function') [cb, encoding] = [encoding, undefined]
    // Node: writes after a disconnect go nowhere. A stream learns it from writeChunk itself.
    if (this._gone || (!this._streaming && this._handle.clientGone)) return false
    if (this.writableEnded) {
      const err = new Error('write after end')
      err.code = 'ERR_STREAM_WRITE_AFTER_END'
      process.nextTick(() => (cb ? cb(err) : this.emit('error', err)))
      return false
    }
    if (!this.headersSent) this._implicitHeader()
    if (cb) process.nextTick(cb)
    const empty = chunk == null || chunk.length === 0
    if (this._streaming) return empty ? !this._needDrain : this._push(toChunk(chunk, encoding))
    return this._buffer(empty ? null : chunk, encoding)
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
    this._needDrain = false
    // false: the client left and nobody watched for it. Node emits no 'finish' then.
    if (!this._send(chunk, encoding)) return this._lost()
    this._sent = true
    this.req._unwatchAbort()
    this.headersSent = this.finished = this.writableEnded = true
    process.nextTick(() => {
      // A deferred send resolves before nextTick, where the request context is still active.
      if (!this._sent) return this._lost()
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
// Hands the last chunk to Rust: the one-shot body, or the end of the stream. False: client gone.
ServerResponse.prototype._send = function _send(chunk, encoding) {
  if (!this._streaming) {
    const etagMode = this._deferredEtag(chunk, encoding)
    const body = this._takeBody(chunk, encoding)
    return queueReply(this, this.statusCode, body, this._rxCompress === true, etagMode)
  }
  if (chunk != null && chunk.length !== 0) this._handle.writeChunk(toChunk(chunk, encoding))
  return this._handle.endStream()
}

// RX-29: the ETag header is still the marker from etag.js. 1 or 2: Rust hashes the body it sends (weak or strong).
// 0: the body is not the entity the marker stands for (HEAD, 204, a write() before end), so JS resolves it.
ServerResponse.prototype._deferredEtag = function _deferredEtag(chunk, encoding) {
  if (this._etagEntity === undefined) return 0
  const mark = this[kOutHeaders]?.etag?.[1]
  const utf8 = !encoding || encoding === 'utf8' || encoding === 'utf-8'
  if ((mark === WEAK_MARK || mark === STRONG_MARK) && chunk === this._etagEntity && this._chunks === null && utf8) {
    return mark === WEAK_MARK ? 1 : 2
  }
  this._resolveEtag()
  return 0
}

// Replaces the marker with the real value, hashed here.
ServerResponse.prototype._resolveEtag = function _resolveEtag() {
  const entity = this._etagEntity
  this._etagEntity = undefined
  const header = this[kOutHeaders]?.etag
  if (header?.[1] === WEAK_MARK) header[1] = etag(entity, { weak: true })
  else if (header?.[1] === STRONG_MARK) header[1] = etag(entity, { weak: false })
}

// Sends the head and the chunks written so far, then streams. Skipped when end() ran in the same
// tick: that body went out in one piece.
function startStream(res) {
  if (res._streaming || res.writableEnded || res._gone) return
  res._streaming = true
  try {
    if (!res._handle.startStream(res.statusCode, res._serializeHeaders(), res._rxCompress === true)) {
      res._streaming = false
      res.req._clientGone()
      return
    }
  } catch {
    // A header changed to an invalid value after write(): Node throws from write(); this tick
    // has no caller left, so drop the connection rather than crash the process.
    res.req._unwatchAbort()
    res._handle.destroy()
    return
  }
  const chunks = res._chunks
  res._chunks = null
  res._pending = 0
  if (res.req) res.req._parsedUrl = undefined
  const ok =
    !chunks || chunks.length === 0 || res._handle.writeChunk(chunks.length === 1 ? chunks[0] : Buffer.concat(chunks))
  if (!ok) res._waitDrain()
  else res._drained()
}

// A utf8 string crosses the FFI as is; anything else as bytes.
function toChunk(chunk, encoding) {
  if (typeof chunk !== 'string') return chunk
  return !encoding || encoding === 'utf8' || encoding === 'utf-8' ? chunk : Buffer.from(chunk, encoding)
}

// Before the stream starts: hold the chunk until the next tick, so a same-tick end() sends one body.
ServerResponse.prototype._buffer = function _buffer(chunk, encoding) {
  if (chunk !== null) this._hold(chunk, encoding)
  if (!this._startScheduled) {
    this._startScheduled = true
    process.nextTick(startStream, this)
  }
  if (this._pending < HIGH_WATER) return true
  this._needDrain = true
  return false
}

ServerResponse.prototype._push = function _push(chunk) {
  const ok = this._handle.writeChunk(chunk)
  if (!ok) this._waitDrain()
  return ok
}

// Rust calls back when its queue falls under the high-water mark; the callback is made once.
ServerResponse.prototype._waitDrain = function _waitDrain() {
  this._needDrain = true
  if (this._drainHooked) return
  this._drainHooked = true
  this._handle.onDrain(bind(() => this._drained()))
}

ServerResponse.prototype._drained = function _drained() {
  if (!this._needDrain || this.writableEnded || this._gone) return
  this._needDrain = false
  this.emit('drain')
}

// RX-07: a res 'close' listener also asks Rust to report a disconnect.
ServerResponse.prototype.on = function on(event, fn) {
  if (event === 'close') this.req._watchAbort()
  return EventEmitter.prototype.on.call(this, event, fn)
}
ServerResponse.prototype.addListener = ServerResponse.prototype.on

// Node: res.destroy() destroys the socket; the client sees a reset, res and req close.
ServerResponse.prototype.destroy = function destroy() {
  this.req._unwatchAbort()
  if (!this.destroyed) this.req._clientGone()
  this.destroyed = true
  return this
}

// The client left before the response went out: 'close' with writableFinished === false, as Node.
ServerResponse.prototype._clientGone = function _clientGone() {
  if (this._sent || this._closed) return
  this._closed = this._gone = this.destroyed = true
  this._needDrain = false
  this.emit('close')
}

// end() found the client gone: report it as a disconnect, then mark the response ended.
ServerResponse.prototype._lost = function _lost() {
  this.req._unwatchAbort()
  this.req._clientGone()
  this.headersSent = this.finished = this.writableEnded = true
  return this
}

// Fast path: a lone utf8 string body goes to Rust without a Buffer copy.
ServerResponse.prototype._takeBody = function _takeBody(chunk, encoding) {
  const utf8 = !encoding || encoding === 'utf8' || encoding === 'utf-8'
  if (this._chunks === null && typeof chunk === 'string' && utf8) return chunk
  if (chunk != null && chunk.length !== 0) this._hold(chunk, encoding)
  if (!this._chunks || this._chunks.length === 0) return Buffer.alloc(0)
  return this._chunks.length === 1 ? this._chunks[0] : Buffer.concat(this._chunks)
}

ServerResponse.prototype._hold = function _hold(chunk, encoding) {
  const buf = typeof chunk === 'string' ? Buffer.from(chunk, encoding) : chunk
  this._chunks ??= []
  this._chunks.push(buf)
  this._pending += buf.length
}

// `name:value\n` lines. Re-validates non-primitive/array values: an array or object can change after setHeader.
ServerResponse.prototype._serializeHeaders = function _serializeHeaders(skipEtag = false, skipBlock = false) {
  if (this._etagEntity !== undefined && !skipEtag) this._resolveEtag()
  let head = ''
  const hdrs = this[kOutHeaders]
  for (const k in hdrs) {
    if (skipEtag && k === 'etag') continue
    const [name, value] = hdrs[k]
    if (typeof value === 'string' || typeof value === 'number') {
      head += `${name}:${value}\n`
      continue
    }
    for (const v of Array.isArray(value) ? value : [value]) {
      const str = String(v)
      validateHeaderValue(name, str)
      head += `${name}:${str}\n`
    }
  }
  return skipBlock ? head : head + blockLines(this, hdrs)
}

// A write through Node's OutgoingMessage API can bypass our setHeader, so check the actual header slot.
ServerResponse.prototype._preparedHeaders = function _preparedHeaders() {
  const block = this._headerBlock
  if (!block?.prepared || this._blockDropped) return
  for (const k in this[kOutHeaders]) if (block.names.has(k)) return
  return block.prepared
}

// The header block's lines this response did not set itself (`helmet()`): thirteen constant headers cost thirteen
// lookups and one precomputed string per header, instead of thirteen setHeader calls.
function blockLines(res, hdrs) {
  const block = res._headerBlock
  if (block === undefined) return ''
  const dropped = res._blockDropped
  let head = ''
  for (const [lower, line] of block.lines) {
    if (hdrs?.[lower] === undefined && dropped?.has(lower) !== true) head += line
  }
  return head
}

ServerResponse.prototype.STATUS_CODES = STATUS_CODES

module.exports = { ServerResponse, kOutHeaders }
