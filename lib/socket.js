// RX-18: the Node `Duplex` an `upgrade` listener gets as `socket`, over the Rust connection handle.
// Input arrives one chunk per `_read` (Rust reads the socket only then); output goes through a bounded Rust queue.
const { Duplex } = require('node:stream')
const { bind } = require('./context')

const ERRNO = { ECONNRESET: 'read ECONNRESET', EPIPE: 'write EPIPE', EIO: 'socket error' }

class UpgradeSocket extends Duplex {
  // Half-open like the socket of a Node http server: after the peer's FIN the app ends its side (`ws` does).
  constructor(req, server) {
    super({ allowHalfOpen: true })
    this._req = req
    this._server = server
    this._wcb = null
    // Null when the client has gone before this ran: the socket is never used then.
    this._raw = req._handle.upgrade(bind((err, chunk) => this._onRead(err, chunk)))
    this._raw?.onDrain(bind(() => this._drained()))
  }
  _onRead(err, chunk) {
    if (this.destroyed || !this._raw) return // no socket was made (the client left first), or it is gone
    if (!err) return void this.push(chunk)
    if (err.message !== 'closed') return this.destroy(errno(err.message))
    // The connection is over. Input that arrived with its end is still unread: let the reader finish it first.
    if (this._readableState.ended && !this.readableEnded) this.once('end', () => this.destroy())
    else this.destroy()
  }
  _read() {
    this._raw.pull()
  }
  _write(chunk, encoding, cb) {
    if (this._raw.write(chunk)) cb()
    else this._wcb = cb // the Rust queue is full: the drain callback releases the writer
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
