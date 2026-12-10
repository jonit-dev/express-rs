// RX-20: the `etag` package (1.8.1) as express uses it, with Node's one-shot crypto.hash() in place of
// a crypto Hash object per response. Same bytes out (test/integration/etag.test.mjs). Installed in
// the require cache before express loads, so express, send and serve-static all get it.
const crypto = require('node:crypto')
const path = require('node:path')

const file = require.resolve('etag', { paths: [path.dirname(require.resolve('express'))] })
const original = require(file)

function entitytag(entity) {
  if (entity.length === 0) return '"0-2jmj7l5rSw0yVb/vlWAYkK/YBwk"'
  const hash = crypto.hash('sha1', entity, 'base64').substring(0, 27)
  const len = typeof entity === 'string' ? Buffer.byteLength(entity, 'utf8') : entity.length
  return `"${len.toString(16)}-${hash}"`
}

// fs.Stats, null and bad input keep the original path (and its errors).
function etag(entity, options) {
  if (typeof entity !== 'string' && !Buffer.isBuffer(entity)) return original(entity, options)
  const tag = entitytag(entity)
  return options && options.weak === true ? `W/${tag}` : tag
}

require.cache[file].exports = etag
module.exports = { etag, original }
