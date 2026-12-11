// RX-30: a lean res.json() for the common shape. Express's json() -> send() builds the same three headers
// (Content-Type, Content-Length, ETag) through res.get/res.set/app.get calls, a Buffer copy of the body and
// a generic etag wrapper. For the stock settings this does the same work directly and ends the response
// with the same headers in the same order. Any other shape (custom etag fn, json replacer/spaces/escape, a
// Content-Type or ETag already set, a patched res.send/set/setHeader, HEAD, 204/205/304, headers already sent) runs
// Express's own json() untouched.
const path = require('node:path')
const { etag, deferEtagFor, canDeferEtag } = require('./etag')
const { kOutHeaders } = require('./response')

const utils = require(path.join(path.dirname(require.resolve('express')), 'lib/utils.js'))
const JSON_TYPE = 'application/json; charset=utf-8'

// RX-29: true when Express's next etag() call is its own stock generator, not user code (a custom `etag fn` may call the
// `etag` package itself, and must get a real value).
const stockEtag = (res) => {
  const fn = res.app.settings['etag fn']
  return fn === utils.wetag || fn === utils.etag
}

function leanJson(expressResponse) {
  const expressJson = expressResponse.json
  const expressSend = expressResponse.send
  const expressSet = expressResponse.set
  const expressSetHeader = expressResponse.setHeader
  return function json(obj) {
    const settings = this.app.settings
    const etagFn = settings['etag fn']
    const out = this[kOutHeaders]
    if (
      this.send !== expressSend ||
      this.set !== expressSet || // Express's json() reaches both through set()/setHeader(); a patch must still run
      this.setHeader !== expressSetHeader ||
      (etagFn !== utils.wetag && etagFn !== utils.etag) ||
      settings['json escape'] ||
      settings['json replacer'] ||
      settings['json spaces'] ||
      this.headersSent ||
      this.req.method === 'HEAD' ||
      this.statusCode === 204 ||
      this.statusCode === 205 ||
      this.statusCode === 304 ||
      (out !== null && (out['content-type'] || out.etag || out['transfer-encoding']))
    ) {
      return expressJson.call(this, obj)
    }
    const body = JSON.stringify(obj)
    if (typeof body !== 'string') return expressJson.call(this, obj) // undefined, a function or a symbol
    this._setTrusted('Content-Type', 'content-type', JSON_TYPE)
    this._setTrusted('Content-Length', 'content-length', String(Buffer.byteLength(body)))
    const deferred = canDeferEtag(this) // RX-29: no validator header, so Rust hashes the body it sends
    if (deferred) deferEtagFor(this)
    this._setTrusted('ETag', 'etag', etag(body, etagFn === utils.wetag ? { weak: true } : undefined))
    if (!deferred && this.req.fresh) return expressSend.call(this, body) // the headers are set: send() takes the 304 path
    this.end(body)
    return this
  }
}

module.exports = { leanJson, stockEtag }
