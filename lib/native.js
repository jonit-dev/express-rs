// RX-03: middleware Rust can run before JS. Each export returns the real Express middleware,
// tagged with a native spec. listen() moves the leading run of tagged layers into Rust;
// the JS layer stays in the stack for every case Rust passes on.
const path = require('node:path')
const express = require('express')

const NATIVE = Symbol('express-rs.native')
const MAX_MAXAGE = 60 * 60 * 24 * 365 * 1000 // send's cap
const NATIVE_FILE_LIMIT = 1024 * 1024 // larger files stream through serve-static

// Resolve send's own copies so native headers match it exactly.
const sendDir = path.dirname(
  require.resolve('send', { paths: [require.resolve('serve-static', { paths: [require.resolve('express')] })] }),
)
const mime = require(require.resolve('mime-types', { paths: [sendDir] }))
const ms = require(require.resolve('ms', { paths: [sendDir] }))
const bytes = require(
  require.resolve('bytes', {
    paths: [path.dirname(require.resolve('body-parser', { paths: [require.resolve('express')] }))],
  }),
)

let mimeTable
function mimeTypes() {
  mimeTable ??= Object.keys(mime.types)
    .map((ext) => `${ext}\t${mime.contentType(ext)}`)
    .join('\n')
  return mimeTable
}

// Options Rust reproduces. dotfiles/index/redirect are safe: Rust passes dot paths and directories to JS.
const STATIC_OPTIONS = new Set([
  'maxAge',
  'maxage',
  'immutable',
  'etag',
  'lastModified',
  'cacheControl',
  'index',
  'redirect',
  'dotfiles',
  'fallthrough',
])

function staticSpec(root, opts) {
  if (Object.keys(opts).some((k) => !STATIC_OPTIONS.has(k)) || opts.fallthrough === false) return null
  let maxAge = opts.maxAge || opts.maxage
  maxAge = typeof maxAge === 'string' ? ms(maxAge) : Number(maxAge)
  maxAge = Number.isNaN(maxAge) ? 0 : Math.min(Math.max(0, maxAge), MAX_MAXAGE)
  return {
    kind: 'static',
    root: path.resolve(root),
    cacheControl:
      opts.cacheControl === false
        ? undefined
        : `public, max-age=${Math.floor(maxAge / 1000)}${opts.immutable ? ', immutable' : ''}`,
    etag: opts.etag !== false,
    lastModified: opts.lastModified !== false,
    maxBytes: NATIVE_FILE_LIMIT,
  }
}

// Two declared params, no default: express.static.length must stay 2 (test/exports.js).
function serveStatic(root, options) {
  const js = express.static(root, options)
  const spec = staticSpec(root, options ?? {})
  if (!spec) return js
  const mw = function serveStatic(req, res, next) {
    // Rust already looked this path up and found no file: skip the second lookup.
    if (mw.missBits && req._handle && req._handle.nativeMiss & mw.missBits) return next()
    return js(req, res, next)
  }
  mw[NATIVE] = spec
  mw.missBits = 0
  return mw
}

// body-parser middleware, tagged so Rust buffers matching bodies. Only the default `type` is native.
function bodyStage(parse, type) {
  return function parser(options) {
    const js = parse(options)
    if (options?.type === undefined) {
      const limit = options?.limit
      js[NATIVE] = {
        kind: 'body',
        types: [type],
        limit: typeof limit === 'number' ? limit : bytes.parse(limit ?? '100kb'),
      }
    }
    return js
  }
}

const PLAIN_MOUNT = /^\/[^:*?()[\]]*$/

// Registers the leading run of native layers on the Rust server, in Express order.
function registerNative(app, server) {
  server.setPoweredBy(app.enabled('x-powered-by'))
  server.setMimeTypes(mimeTypes())
  const caseSensitive = app.enabled('case sensitive routing')
  let i = 0
  for (const layer of app.router.stack) {
    const spec = layer.route === undefined && layer.handle[NATIVE]
    if (!spec || typeof layer.rawPath !== 'string' || !PLAIN_MOUNT.test(layer.rawPath) || i >= 32) break
    if (spec.kind === 'body') {
      server.addBody(spec)
      continue
    }
    server.addStatic({ ...spec, mount: layer.rawPath.replace(/\/+$/, ''), caseSensitive })
    layer.handle.missBits |= 1 << i++
  }
}

module.exports = {
  static: serveStatic,
  json: bodyStage(express.json, 'application/json'),
  urlencoded: bodyStage(express.urlencoded, 'application/x-www-form-urlencoded'),
  registerNative,
}
