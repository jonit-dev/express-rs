// RX-03: middleware Rust can run before JS. Each export returns the real Express middleware,
// tagged with a native spec. listen() moves the leading run of tagged layers into Rust;
// the JS layer stays in the stack for every case Rust passes on.
const path = require('node:path')
const express = require('express')
const corsPkg = require('cors')
const compressionPkg = require('compression')
const { simplePaths } = require('./prematch')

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
    // Rust already looked this path up for this app and found no file: skip the second lookup.
    const bits = mw.apps.get(req.app)
    if (bits && req._handle && req._handle.nativeMiss & bits) return next()
    return js(req, res, next)
  }
  mw[NATIVE] = spec
  mw.apps = new WeakMap() // app -> its miss bits; one instance may serve several apps
  return mw
}

// body-parser middleware, tagged so Rust buffers matching bodies. Only the default `type` is native.
// `fast` parses a buffered body without body-parser's stream machinery (default options only).
function bodyStage(parse, type, fast) {
  return function parser(options) {
    const js = parse(options)
    if (options?.type !== undefined) return js
    const useFast = fast && (!options || Object.keys(options).every((k) => k === 'limit'))
    const mw = useFast
      ? function parser(req, res, next) {
          const body = req._buffered ? fast(req, mw[NATIVE].limit) : NOT_PARSED
          if (body === NOT_PARSED) return js(req, res, next)
          req.body = body
          req._consumeBuffered()
          next()
        }
      : js
    const limit = options?.limit
    mw[NATIVE] = {
      kind: 'body',
      types: [type],
      limit: typeof limit === 'number' ? limit : bytes.parse(limit ?? '100kb'),
    }
    return mw
  }
}

const NOT_PARSED = Symbol('not-parsed')
const UTF8_JSON = new Set(['application/json', 'application/json;charset=utf-8'])
const FIRST_CHAR = /^[ \t\n\r]*([^ \t\n\r])/ // body-parser's firstchar()

// body-parser json()'s success path for a Rust-buffered utf-8 body. Anything else returns
// NOT_PARSED and the real body-parser runs, so every error stays exact.
function fastJson(req, limit) {
  const buf = req._buffered()
  const type = String(req.headers['content-type'] ?? '')
  // Rust buffers up to the largest limit of any json() mount: this one may allow less.
  if (!buf || buf.length > limit || !UTF8_JSON.has(type.toLowerCase().replaceAll(' ', ''))) return NOT_PARSED
  let text = buf.toString()
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1) // iconv-lite drops the BOM
  if (text.length === 0) return {}
  const first = FIRST_CHAR.exec(text)?.[1]
  if (first !== '{' && first !== '[') return NOT_PARSED
  try {
    return JSON.parse(text)
  } catch {
    return NOT_PARSED
  }
}

// cors(): Rust answers preflights with the headers the real package sets. A function or
// pattern origin depends on the request, so it stays in JS.
function cors(options) {
  const js = corsPkg(options)
  const origin = options?.origin
  if (
    typeof options === 'function' ||
    !(origin === undefined || typeof origin === 'string') ||
    options?.preflightContinue
  ) {
    return js
  }
  const preflight = probeCors(js, 'OPTIONS')
  if (preflight.ended) {
    js[NATIVE] = {
      kind: 'cors',
      status: preflight.status,
      headers: preflight.headers,
      simpleHeaders: probeCors(js, 'GET').headers,
      reflectHeaders: !(options?.allowedHeaders || options?.headers),
    }
  }
  return js
}

// Runs the real cors middleware once on a stub request and records what it sets.
function probeCors(mw, method) {
  const headers = new Map()
  let ended = false
  const res = {
    statusCode: 200,
    setHeader: (k, v) => headers.set(k, v),
    getHeader: (k) => headers.get(k),
    end: () => {
      ended = true
    },
  }
  mw({ method, headers: {} }, res, () => {})
  const lines = [...headers].filter(([k]) => k.toLowerCase() !== 'content-length')
  return { ended, status: res.statusCode, headers: lines.map(([k, v]) => `${k}:${v}`).join('\n') }
}

let compressibleTable
function compressibleTypes() {
  const dir = path.dirname(require.resolve('compressible', { paths: [require.resolve('compression')] }))
  const db = require(require.resolve('mime-db', { paths: [dir] }))
  compressibleTable ??= Object.entries(db)
    .filter(([, d]) => d.compressible !== undefined)
    .map(([type, d]) => `${type}\t${d.compressible ? 1 : 0}`)
    .join('\n')
  return compressibleTable
}

// compression(): Rust compresses the finished response. Options other than threshold
// (filter, level, brotli...) keep the real package in JS.
function compression(options) {
  const js = compressionPkg(options)
  if (options && Object.keys(options).some((k) => k !== 'threshold')) return js
  const mw = function compression(req, res, next) {
    if (!mw.apps.has(req.app)) return js(req, res, next)
    res._rxCompress = true // Rust compresses this reply: only responses that pass this layer
    res.flush = noop // the package adds it; the shim sends the body at res.end
    return next()
  }
  mw[NATIVE] = { kind: 'compress', threshold: bytes.parse(options?.threshold) ?? 1024 }
  mw.apps = new WeakSet() // apps whose Rust server runs this stage natively
  return mw
}

function noop() {}

const ROUTER_MADE = Symbol.for('express-rs.routerMade') // set by lib/express.js when app.router is first read
const PLAIN_MOUNT = /^\/[^:*?()[\]]*$/

// Registers the leading run of native layers on the Rust server, in Express order.
// uv (RX-21 libuv lane): cors preflight answers on the V8 thread (tier 0), static file reads and compression run on
// the Tokio offload pool (RX-23); bodies are buffered by the lane anyway. The native 404 is armed here too.
function registerNative(app, server, uv = false) {
  server.setPoweredBy(app.enabled('x-powered-by'))
  server.setMimeTypes(mimeTypes())
  // Express creates the router on first use, with the routing settings of that moment: do not create it here.
  if (!app[ROUTER_MADE]) return
  const ctx = { app, uv, caseSensitive: app.enabled('case sensitive routing'), bit: 0 }
  for (const layer of app.router.stack) {
    const spec = layer.route === undefined && layer.handle[NATIVE]
    if (!spec || typeof layer.rawPath !== 'string' || !PLAIN_MOUNT.test(layer.rawPath) || ctx.bit >= 32) break
    if (!addStage(server, layer, spec, ctx)) break
  }
  if (uv) server.setTier0(app.router, app.settings, simplePaths(app.router))
}

// Adds one native layer to the Rust server. False ends the native run.
function addStage(server, layer, spec, ctx) {
  if (spec.kind === 'body') {
    if (!ctx.uv) server.addBody(spec)
  } else if (spec.kind === 'static') {
    server.addStatic({ ...spec, mount: layer.rawPath.replace(/\/+$/, ''), caseSensitive: ctx.caseSensitive })
    const apps = layer.handle.apps
    apps.set(ctx.app, (apps.get(ctx.app) ?? 0) | (1 << ctx.bit++))
  } else {
    // cors and compression apply to every path only when mounted at '/'.
    if (layer.rawPath !== '/') return false
    if (spec.kind === 'cors') server.addCors(spec)
    else {
      server.addCompress({ ...spec, table: compressibleTypes() })
      layer.handle.apps.add(ctx.app)
    }
  }
  return true
}

// True when the app mounts express.static or the default compression(): their file reads and encoding run on the
// Tokio pool. On the libuv lane every such request hops to the pool and back, which cost 5 to 12% on the api and
// static rows at one core (PRD-RX-22 crossover table), so these apps stay on the Tokio lane.
function offloads(app) {
  return (
    app[ROUTER_MADE] === true &&
    app.router.stack.some((l) => l.route === undefined && ['static', 'compress'].includes(l.handle[NATIVE]?.kind))
  )
}

module.exports = {
  offloads,
  static: serveStatic,
  json: bodyStage(express.json, 'application/json', fastJson),
  urlencoded: bodyStage(express.urlencoded, 'application/x-www-form-urlencoded'),
  cors,
  compression,
  registerNative,
}
