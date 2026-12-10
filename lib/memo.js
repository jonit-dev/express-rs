// RX-20: express recomputes two pure string functions on every response: utils.setCharset
// (content-type parse + format) and mime-types contentType(). The same input gives the same
// string, so keep the result (bounded; errors are not cached). Installed before express loads,
// because express/lib/response.js copies setCharset at load time.
const path = require('node:path')

const dir = path.dirname(require.resolve('express'))
const MAX = 256

function memo(fn) {
  const cache = new Map()
  return function memoized(a, b) {
    if (typeof a !== 'string' || (b !== undefined && typeof b !== 'string')) return fn(a, b)
    const key = b === undefined ? a : `${a}\0${b}`
    let v = cache.get(key)
    if (v === undefined) {
      v = fn(a, b)
      if (cache.size >= MAX) cache.clear() // a flood of distinct types cannot grow memory
      cache.set(key, v)
    }
    return v
  }
}

const utils = require(path.join(dir, 'lib/utils.js'))
utils.setCharset = memo(utils.setCharset)
const mime = require(require.resolve('mime-types', { paths: [dir] }))
mime.contentType = memo(mime.contentType)

module.exports = { memo }
