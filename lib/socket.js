// RX-18: the Node `Duplex` an `upgrade` listener gets as `socket`, over the Rust connection handle.
// Input arrives under a byte credit: a pull lets one window through (Rust reads the socket only while it has credit),
// so small messages cost no native call each. Output goes through a bounded Rust queue.
const { Duplex } = require('node:stream')
const { bind } = require('./context')

// Matches `upgrade::WINDOW` in Rust: the bytes one pull lets through. A pull is due after half of it arrived.
const WINDOW = 64 * 1024
// Up to this many bytes a corked batch is joined into one native write; above it each chunk is queued as it is.
const WRITEV_COPY_MAX = 16 * 1024
const ERRNO = { ECONNRESET: 'read ECONNRESET', EPIPE: 'write EPIPE', EIO: 'socket error' }

class UpgradeSocket extends Duplex {
  // Half-open like the socket of a Node http server: after the peer's FIN the app ends its side (`ws` does).
  constructor(req, server) {
    super({ allowHalfOpen: true })
    this._req = req
    this._server = server
    this._wcb = null
    this._owed = 0 // bytes received since the last pull
    // Null when the client has gone before this ran: the socket is never used then.
    const sink = bind((err, n) => this._onRead(err, n))
    this._raw = server._uv ? req._handle.upgradeLocal(sink) : req._handle.upgrade(sink)
    this._raw?.onDrain(bind(() => this._drained()))
    // Like a net.Socket, read ahead before anybody reads: an idle socket still learns of the peer's FIN or reset.
    this._raw?.pull()
  }
  // `n` is how many bytes of input wait in Rust, or null at the end of the input. The copy goes into a pooled Buffer
  // (a Buffer made by Rust costs several times more than a slice of Node's pool).
  _onRead(err, n) {
    if (this.destroyed || !this._raw) return // no socket was made (the client left first), or it is gone
    if (!err) {
      if (n === null) {
        this.push(null)
        this.read(0) // 'end' comes at the end of the input, also while nobody reads (as net.Socket)
        return
      }
      const chunk = Buffer.allocUnsafe(n)
      const got = this._raw.readInto(chunk) // n, unless the event and the chunk went out of step
      this._owed += n
      if (got > 0) this.push(got === n ? chunk : chunk.subarray(0, got))
      return
    }
    if (err.message !== 'closed') return this.destroy(errno(err.message))
    // The connection is over. Input that arrived with its end is still unread: let the reader finish it first.
    if (this._readableState.ended && !this.readableEnded) this.once('end', () => this.destroy())
    else this.destroy()
  }
  _read() {
    if (this._owed < WINDOW / 2) return
    this._owed = 0
    this._raw.pull()
  }
  _write(chunk, encoding, cb) {
    if (this._raw.write(chunk)) cb()
    else this._wcb = cb // the Rust queue is full: the drain callback releases the writer
  }
  // `ws` writes a frame as a 2-byte header and a payload inside cork()/uncork(). Without `_writev` that is two native
  // writes and two socket writes per frame; `net.Socket` sends them as one.
  _writev(chunks, cb) {
    let total = 0
    for (const { chunk } of chunks) total += chunk.length
    let ok = true
    if (chunks.length === 2 && total <= WRITEV_COPY_MAX) ok = this._raw.write2(chunks[0].chunk, chunks[1].chunk)
    else if (total <= WRITEV_COPY_MAX)
      ok = this._raw.write(
        Buffer.concat(
          chunks.map((c) => c.chunk),
          total,
        ),
      )
    else for (const { chunk } of chunks) ok = this._raw.write(chunk) // a big payload is queued as it is
    if (ok) cb()
    else this._wcb = cb
  }
  _drained() {
    if (this.destroyed) return
    const cb = this._wcb
    this._wcb = null
    if (cb) cb()
  }
  _final(cb) {
    this._raw.end()
    cb()
  }
  _destroy(err, cb) {
    this._raw.destroy()
    // A write parked on a full queue never sees its drain now: settle it, as net.Socket does.
    const wcb = this._wcb
    this._wcb = null
    if (wcb) wcb(err ?? errno('ECANCELED'))
    cb(err)
  }
  get remoteAddress() {
    return this._req._handle.remoteAddress
  }
  get remotePort() {
    return this._req._handle.remotePort
  }
  get remoteFamily() {
    return this.remoteAddress.includes(':') ? 'IPv6' : 'IPv4'
  }
  get localAddress() {
    return this._server.address()?.address
  }
  get localPort() {
    return this._server.address()?.port
  }
  address() {
    return this._server.address()
  }
  // Timers, Nagle and keep-alive have no meaning here: the connection has none of Node's per-socket timers.
  setTimeout() {
    return this
  }
  setNoDelay() {
    return this
  }
  setKeepAlive() {
    return this
  }
  ref() {
    return this
  }
  unref() {
    return this
  }
}

function errno(code) {
  const err = new Error(ERRNO[code] ?? code)
  err.code = code
  return err
}

module.exports = { UpgradeSocket }
