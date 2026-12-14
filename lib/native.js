// RX-03: middleware Rust can run before JS. Each export returns the real Express middleware,
// tagged with a native spec. listen() moves the leading run of tagged layers into Rust;
// the JS layer stays in the stack for every case Rust passes on.
const { validateHeaderName, validateHeaderValue } = require('node:http')
const path = require('node:path')
const querystring = require('node:querystring')
const { isProxy } = require('node:util').types
const express = require('express')
const corsPkg = require('cors')
const compressionPkg = require('compression')
const vary = require(require.resolve('vary', { paths: [path.dirname(require.resolve('cors'))] }))
const multipart = require('./multipart')
const { validate } = require('./validate')
const { simplePaths } = require('./prematch')
const lower = require('./lower')
const access = require('./access')
const { bind } = require('./context')
const { intact, combinedBlock } = require('./pipeline')
const { JsonSnapshot, PreparedHeaders, RateLimiter, ResponseCache } = require('../index.js')

const policies = new WeakMap()
const NATIVE = Symbol.for('express-rs.native')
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
          if (req._unframed === true) return skipUnframed(req, next)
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
      fastJson: useFast && fast === fastJson,
      types: [type],
      limit: typeof limit === 'number' ? limit : bytes.parse(limit ?? '100kb'),
    }
    return mw
  }
}

function skipUnframed(req, next) {
  if (!('body' in req)) req.body = undefined
  next()
}

const NOT_PARSED = Symbol('not-parsed')
const FIRST_CHAR = /^[ \t\n\r]*([^ \t\n\r])/ // body-parser's firstchar()

// body-parser json()'s success path for a Rust-buffered utf-8 body. Anything else returns
// NOT_PARSED and the real body-parser runs, so every error stays exact.
function fastJson(req, limit) {
  if (req._buf !== undefined) return NOT_PARSED // a stream or an earlier parser already took the body
  if ((req._headers !== undefined || req._customHeaders) && !jsHeadersAreUtf8Json(req.headers)) return NOT_PARSED // JS may have rewritten them
  // One FFI call: Rust checks the type, the encoding and the limit, and hands over the text (null: not its case).
  const text = req._handle.takeJson(limit)
  if (text === null) return NOT_PARSED
  const body = parseJsonText(text)
  if (body === NOT_PARSED) req._buf = Buffer.from(text) // the real parser reads it
  return body
}

// Rust checks the wire headers only; once JS holds req.headers it may have changed them, so check that view too.
const UTF8_JSON = new Set(['application/json', 'application/json;charset=utf-8'])
function jsHeadersAreUtf8Json(h) {
  if (h['transfer-encoding'] === undefined && Number.isNaN(+h['content-length'])) return false
  const type = String(h['content-type'] ?? '')
    .toLowerCase()
    .replaceAll(' ', '')
  const enc = h['content-encoding']
  return UTF8_JSON.has(type) && (!enc || String(enc).toLowerCase() === 'identity')
}

function parseJsonText(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1) // iconv-lite drops the BOM
  if (text.length === 0) return {}
  const c = text.charCodeAt(0)
  if (c !== 0x7b && c !== 0x5b) {
    // not '{' or '[' first: leading whitespace is allowed, anything else is body-parser's strict-mode error
    const first = FIRST_CHAR.exec(text)?.[1]
    if (first !== '{' && first !== '[') return NOT_PARSED
  }
  try {
    return JSON.parse(text)
  } catch {
    return NOT_PARSED
  }
}

// cors(): Rust answers preflights with the headers the real package sets. A function or
// pattern origin depends on the request, so it stays in JS. For a fixed origin the real package
// sets the same headers on every non-OPTIONS request and never reads the request's `origin` header,
// so the layer replays that recorded list: no per-request header read, no closures.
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
  if (!preflight.ended) return js
  const simple = probeCors(js, 'GET')
  // Only values safe for the prepared header format can be replayed.
  // Invalid options must still raise through the package at request time.
  try {
    for (const [name, value] of [...simple.list, ...preflight.list]) validateHeaderValue(name, value)
  } catch {
    return js
  }
  // The recorded list is ours: the package produced these names and values once, at setup. So the reply stores them as
  // trusted headers (no name/value validation per request) and keeps the lower-case form for the `Vary` check.
  const trusted = simple.list.map(([name, value]) => [name, name.toLowerCase(), value])
  const mw = function corsMiddleware(req, res, next) {
    if (req._server?._pipelineStats) req._server._pipelineStats.calls++
    // Exactly the package's preflight test, without the `toUpperCase()` allocation for a normal method.
    const method = req.method
    if (method === 'OPTIONS' || (method != null && method.length === 7 && method.toUpperCase() === 'OPTIONS'))
      return js(req, res, next)
    const setTrusted = res._setTrusted
    for (const [name, lower, value] of trusted) {
      if (lower === 'vary')
        vary(res, value) // merges with a Vary the app set earlier, as the package does
      else if (setTrusted !== undefined) res._setTrusted(name, lower, value)
      else res.setHeader(name, value)
    }
    next()
  }
  mw[NATIVE] = {
    kind: 'cors',
    status: preflight.status,
    headers: preflight.headers,
    simpleHeaders: simple.headers,
    reflectHeaders: !(options?.allowedHeaders || options?.headers),
  }
  policies.set(mw, { cors: simple.list })
  return mw
}

let helmetPkg

// express.helmet(): helmet() sets the same headers on every request; they depend only on its options. Probe the real
// package once at setup with two different stub requests, then replay the (identical) result as one precomputed block
// per reply (see `_useHeaderBlock`): no thirteen setHeader calls, no per-call validation, no serialize loop. An option
// whose value is computed per request (a CSP nonce function) makes the two probes differ, and the real package stays in
// JS untouched. Same headers on the wire, computed once instead of per request. The block rides on the response, so it
// covers replies JS sends; a file served by the native static stage needs the package (`require('helmet')`) instead.
function helmet(options) {
  if (helmetPkg === undefined) {
    try {
      helmetPkg = require('helmet')
    } catch {
      helmetPkg = null
    }
  }
  if (!helmetPkg) throw new Error("express.helmet() needs the 'helmet' package installed (npm i helmet)")
  const js = helmetPkg(options)
  // A function anywhere in the options (helmet's per-request CSP nonce is one) is not a constant: keep the package.
  const spec = hasFunction(options) ? null : probeHelmet(js)
  if (!spec) return js
  function helmetHeaders(req, res, next) {
    if (req._server?._pipelineStats) req._server._pipelineStats.calls++
    // Not our response (http.createServer(app), supertest(app), app.inject(), a mount under real express): run the package.
    if (typeof res._useHeaderBlock !== 'function') return js(req, res, next)
    res._useHeaderBlock(spec.block)
    // helmet's removeHeader('X-Powered-By') and friends still apply (the shim adds none by itself).
    for (const name of spec.removed) res.removeHeader(name)
    next()
  }
  policies.set(helmetHeaders, spec)
  return helmetHeaders
}

// True when an option value is a function (or holds one): its header is computed per request.
function hasFunction(value, depth = 0) {
  if (typeof value === 'function') return true
  if (value === null || typeof value !== 'object' || depth > 4) return false
  if (Array.isArray(value)) return value.some((v) => hasFunction(v, depth + 1))
  if (value instanceof Set || value instanceof Map) return [...value].some((v) => hasFunction(v, depth + 1))
  return Object.values(value).some((v) => hasFunction(v, depth + 1))
}

// Two fake requests: a header value that changes between them is not a constant, so the spec cannot be replayed.
const PROBE_REQUESTS = [
  { method: 'GET', url: '/', headers: {} },
  { method: 'POST', url: '/probe?x=1', headers: { cookie: 'a=b' } },
]

function probeHelmet(js) {
  const first = probeHelmetOnce(js, PROBE_REQUESTS[0])
  const second = probeHelmetOnce(js, PROBE_REQUESTS[1])
  if (first === null || second === null || !sameProbe(first, second)) return null
  const lines = new Map()
  const names = new Map()
  for (const [lower, [name, value]] of first.headers) {
    lines.set(lower, `${name}:${value}\n`)
    names.set(lower, [name, value])
  }
  const prepared = new PreparedHeaders([...lines.values()].join(''))
  return { block: { lines, names, prepared }, removed: first.removed }
}

// Runs the whole helmet chain once against a stub response and records what it set, in order.
function probeHelmetOnce(js, req) {
  const headers = new Map()
  const removed = []
  const res = {
    locals: {},
    setHeader(name, value) {
      validateHeaderName(name)
      validateHeaderValue(name, value)
      headers.set(String(name).toLowerCase(), [String(name), String(value)])
      return res
    },
    getHeader(name) {
      return headers.get(String(name).toLowerCase())?.[1]
    },
    removeHeader(name) {
      const lower = String(name).toLowerCase()
      headers.delete(lower)
      removed.push(String(name))
    },
  }
  let done = false
  try {
    js(req, res, () => {
      done = true
    })
  } catch {
    return null // the option needs a real request: the package keeps running in JS
  }
  return done ? { headers: [...headers], removed } : null
}

function sameProbe(a, b) {
  if (a.removed.length !== b.removed.length) return false
  for (let i = 0; i < a.removed.length; i++) if (a.removed[i] !== b.removed[i]) return false
  if (a.headers.length !== b.headers.length) return false
  for (let i = 0; i < a.headers.length; i++) {
    const [ka, va] = a.headers[i]
    const [kb, vb] = b.headers[i]
    if (ka !== kb || va[0] !== vb[0] || va[1] !== vb[1]) return false
  }
  return true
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
  const list = [...headers]
  const lines = list.filter(([k]) => k.toLowerCase() !== 'content-length')
  return { ended, status: res.statusCode, list, headers: lines.map(([k, v]) => `${k}:${v}`).join('\n') }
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

// RX-19: opt-in rate limit and response cache. Each factory returns a full JS middleware backed by a Rust store.
// When the layer leads the stack, Rust also answers from that store before JS runs (see addInline).
const RATE_MESSAGE = 'Too many requests, please try again later.'
const MAX_CACHED_BODY = 1024 * 1024 // Rust drops larger bodies too
const UNCACHEABLE = /(?:^|,)\s*(?:no-store|no-cache|private)\s*(?:[,=]|$)/i
// Request headers that make a stored reply the wrong answer: the cache leaves those requests to the handler.
const SKIPPED = ['authorization', 'cookie', 'range', 'if-range', 'if-match', 'if-unmodified-since']
const HOP_BY_HOP = new Set(['content-length', 'date', 'connection', 'keep-alive', 'transfer-encoding'])

function positiveInt(value, name) {
  if (!Number.isInteger(value) || value < 1 || value > 0xffffffff)
    throw new TypeError(`${name} must be a positive integer`)
  return value
}

// A fixed window per key, with express-rate-limit's draft-6 headers and its 429.
function rateLimit(options) {
  const windowMs = positiveInt(options?.windowMs, 'rateLimit windowMs')
  const limit = positiveInt(options.limit, 'rateLimit limit')
  const key = options.key ?? 'ip'
  if (key !== 'ip' && typeof key !== 'function') throw new TypeError("rateLimit key must be 'ip' or a function")
  const limiter = new RateLimiter(windowMs, limit)
  const policy = `${limit};w=${Math.ceil(windowMs / 1000)}`
  const mw = function rateLimit(req, res, next) {
    const { count, resetMs } = limiter.hit(String(key === 'ip' ? req.ip : key(req)))
    const reset = String(Math.ceil(resetMs / 1000))
    res.setHeader('RateLimit-Policy', policy)
    res.setHeader('RateLimit-Limit', String(limit))
    res.setHeader('RateLimit-Remaining', String(Math.max(0, limit - count)))
    res.setHeader('RateLimit-Reset', reset)
    if (count <= limit) return next()
    res.setHeader('Retry-After', reset)
    res.status(429).send(RATE_MESSAGE)
  }
  // A key function needs JS for every request: only the socket address key can be checked in Rust.
  if (key === 'ip') mw[NATIVE] = { kind: 'rateLimit', limiter, message: RATE_MESSAGE }
  return mw
}

// Caches 200 replies to GET until ttlMs ends. Replies that say no-store, no-cache or private, set a cookie, carry a
// Content-Encoding (a JS compression() around cache()), or
// vary on a header not listed in `vary` are not stored. A request with Authorization, with Cookie (unless `vary`
// lists it) or with a range or precondition other than If-None-Match / If-Modified-Since goes to the handler.
function cache(options) {
  const ttlMs = positiveInt(options?.ttlMs, 'cache ttlMs')
  const vary = (options.vary ?? []).map((h) => String(h).toLowerCase())
  const store = new ResponseCache(ttlMs, vary)
  const skip = SKIPPED.filter((h) => h !== 'cookie' || !vary.includes('cookie'))
  const mw = function cache(req, res, next) {
    if (req.method !== 'GET' || skip.some((h) => req.headers[h] !== undefined)) return next()
    const key = vary.reduce((k, h) => `${k}\n${req.headers[h] ?? ''}`, req.originalUrl)
    const hit = store.get(key)
    if (hit) return replay(res, hit)
    const end = res.end
    res.end = function end_(chunk, encoding, ...rest) {
      const streamed = res.headersSent // a write came first
      const out = end.call(this, chunk, encoding, ...rest)
      // After end(): writeHead hooks (on-headers, cookie-session) have run, so the head is final. headersSent is
      // false when end() found the client gone and sent nothing: that head is not final.
      const entry = !streamed && res.headersSent && cacheable(res, chunk, encoding, vary)
      if (entry) store.put(key, entry.headers, entry.body)
      return out
    }
    next()
  }
  mw[NATIVE] = { kind: 'cache', store }
  return mw
}

// True when the reply head allows a stored copy. An encoded reply is never stored: a compression() that runs around
// cache() encodes inside res.end, so the chunk cache() sees is the plain body while the head says gzip (native-mw-4).
function storable(res, vary) {
  if (res.statusCode !== 200 || res.hasHeader('set-cookie')) return false
  const encoding = String(res.getHeader('content-encoding') ?? 'identity')
    .trim()
    .toLowerCase()
  if (encoding !== 'identity') return false
  if (UNCACHEABLE.test(String(res.getHeader('cache-control') ?? ''))) return false
  const varied = String(res.getHeader('vary') ?? '').split(',')
  return varied.every((h) => h.trim() === '' || vary.includes(h.trim().toLowerCase()))
}

// The head and body to store for this reply, or null. Headers of the rate limiter belong to each request.
function cacheable(res, chunk, encoding, vary) {
  if (!storable(res, vary) || (chunk != null && typeof chunk !== 'string' && !Buffer.isBuffer(chunk))) return null
  const body = typeof chunk === 'string' ? Buffer.from(chunk, encoding) : (chunk ?? Buffer.alloc(0))
  if (body.length > MAX_CACHED_BODY) return null
  let headers = ''
  for (const [name, value] of Object.entries(res.getHeaders())) {
    if (!HOP_BY_HOP.has(name) && !name.startsWith('ratelimit-'))
      for (const v of [].concat(value)) headers += `${name}:${v}\n`
  }
  return { headers, body }
}

// Answers from a stored reply. res.send keeps the 304 answer for a fresh conditional request.
function replay(res, { headers, body }) {
  const seen = new Set()
  for (const line of headers.split('\n')) {
    const i = line.indexOf(':')
    if (i < 1) continue
    const name = line.slice(0, i)
    if (seen.has(name)) res.appendHeader(name, line.slice(i + 1))
    else res.setHeader(name, line.slice(i + 1))
    seen.add(name)
  }
  res.send(body)
}

const ROUTER_MADE = Symbol.for('express-rs.routerMade') // set by lib/express.js when app.router is first read
const PLAIN_MOUNT = /^\/[^:*?()[\]]*$/

// Registers the leading run of native layers on the Rust server, in Express order.
// uv (RX-21 libuv lane): cors preflight answers on the V8 thread (tier 0), static file reads and compression run on
// the Tokio offload pool (RX-23); bodies are buffered by the lane anyway. The native 404 is armed here too.
function registerNative(app, server, uv = false) {
  server.setPoweredBy(app.enabled('x-powered-by'))
  // Express creates the router on first use, with the routing settings of that moment: do not create it here.
  if (!app[ROUTER_MADE]) return
  const ctx = { app, uv, caseSensitive: app.enabled('case sensitive routing'), bit: 0, shaped: false, limited: false }
  const stack = app.router.stack
  for (const layer of stack) {
    // A mixed prefix is guarded at dispatch. An eager native OPTIONS reply
    // would bypass late changes to the leading CORS layer.
    const spec = layer.route === undefined && layer.handle[NATIVE]
    if (spec?.kind === 'cors' && (!policies.has(layer.handle) || policies.get(stack[1]?.handle)?.block)) break
    if (!spec || typeof layer.rawPath !== 'string' || !PLAIN_MOUNT.test(layer.rawPath) || ctx.bit >= 32) break
    if (!addStage(server, layer, spec, ctx)) break
  }
  if (ctx.bit > 0) server.setMimeTypes(mimeTypes())
  lower.register(app, server)
  if (uv) server.setTier0(app.router, app.settings, simplePaths(app.router))
}

// A synchronous GET can run its closure once without building the HTTP facades.
// The prefix must be fully known and the request must pass Rust's input guards.
function stackHeaders(stack, helmet) {
  if (!helmet) return { lines: 'X-Powered-By:Express\n', start: 0 }
  if (helmet.removed.length !== 1 || helmet.removed[0].toLowerCase() !== 'x-powered-by') return
  const cors = policies.get(stack[1]?.handle)?.cors
  if (!cors) return { lines: [...helmet.block.lines.values()].join(''), start: 1 }
  if (stack[1].handle[NATIVE].simpleHeaders !== 'Access-Control-Allow-Origin:*') return
  const block = combinedBlock(helmet, cors, false)
  if (block) return { lines: [...block.lines.values()].join(''), start: 2 }
}

function stackRoute(app, server, stack, helmet, uv) {
  const headers = stackHeaders(stack, helmet)
  if (!headers || !access.isParser(stack[headers.start]?.handle)) return
  let index = headers.start + 1
  if (stack[index]?.handle[NATIVE]?.fastJson) index++
  const logger = access.getLogger(stack[index]?.handle)
  const layer = stack[++index]
  if (!logger || !layer?.route?.methods.get || typeof layer.rawPath !== 'string') return
  if (!lower.lowerable(app) || lower.etagMode(app) !== 'weak' || !app.enabled('x-powered-by')) return
  const source = lower.handlerSource(layer.route)
  const prefix = stack.slice(0, index).map((l) => l.handle)
  const valid = () =>
    !app.settings['trust proxy'] &&
    layer.route?.methods.get &&
    logger.intact() &&
    prefix.every((fn, i) => stack[i] && intact(stack[i], fn))
  const register = uv ? server.setStockRoute : server.setStackRoute
  if (!source || !valid() || !register?.call(server, layer.rawPath, source, headers.lines)) return
  const stats = app[Symbol.for('express-rs.pipelineStats')]
  const run = jsonRunner(app, stack, index, layer, stack[index - 1], stack[0])
  const adapters = { logger, stats, write: bind(access.writeLog) }
  return (text) => {
    if (!valid()) return
    const fields = text.split('\n')
    return run(fields[0], adapters, fields)
  }
}

// Only root-mounted native middleware may precede the first route. Other
// methods, paths, encodings, limits and malformed inputs keep the full Express walk.
function jsonRoute(app, server, uv) {
  if (!app[ROUTER_MADE]) return
  const stack = app.router.stack
  const helmet = policies.get(stack[0]?.handle)
  if (helmet?.block || access.isParser(stack[0]?.handle)) return stackRoute(app, server, stack, helmet, uv)
  if (stack[0]?.route?.methods.get) return registerJson(app, server, { stack, index: 0 })
  return bodyRoute(app, server, uv, stack)
}

function bodyRoute(app, server, uv, stack) {
  const cors = policies.get(stack[0]?.handle)?.cors ? stack[0] : undefined
  if (cors && (cors.rawPath !== '/' || cors.handle[NATIVE].simpleHeaders !== 'Access-Control-Allow-Origin:*')) return
  const start = cors ? 1 : 0
  const stage = stack[start]
  const spec = stage?.handle[NATIVE]
  if (!spec?.fastJson) {
    if (uv) return
    if (spec?.kind === 'compress' && stage.rawPath === '/')
      return registerJson(app, server, { stack, index: start + 1, cors, stage })
    return registerJson(app, server, { stack, index: start, cors })
  }
  if (stage.rawPath !== '/' || !Number.isSafeInteger(spec.limit) || spec.limit < 0 || spec.limit > 0xffffffff) return
  return registerJson(app, server, { stack, index: start + 1, stage, cors, parser: spec })
}

function registerJson(app, server, { stack, index, stage, cors, parser }) {
  const layer = stack[index]
  const route = layer?.route
  if (!route || typeof layer.rawPath !== 'string') return
  if (parser && !/^\/[a-zA-Z0-9._~/-]*$/.test(layer.rawPath)) return
  const source = lower.handlerSource(route)
  const method = route.stack[0]?.method
  if (!source || (parser ? !['post', 'put', 'patch', 'delete'].includes(method) : method !== 'get')) return
  if (!lower.lowerable(app) || lower.etagMode(app) !== 'weak' || !app.enabled('x-powered-by')) return
  if (!server.setJsonRoute(method.toUpperCase(), layer.rawPath, parser?.limit ?? 0, source)) return
  return jsonRunner(app, stack, index, layer, stage, cors, parser)
}

function jsonRunner(app, stack, index, layer, stage, cors, parser) {
  const route = layer.route
  const fn = route.stack[0].handle
  const handle = app.handle
  const settings = app.settings
  const { json, status, send, set, setHeader, end, writeHead } = app.response
  const { parse, stringify } = JSON
  const router = app.router
  const routerHandle = router.handle
  const stageHandle = stage?.handle
  const addCors = cors?.handle
  return function run(text, adapters, fields) {
    if (
      app.handle !== handle ||
      router.handle !== routerHandle ||
      router.stack !== stack ||
      layer.route !== route ||
      stack[index] !== layer ||
      route.stack.length !== 1 ||
      route.stack[0].handle !== fn ||
      stack[0] !== (cors ?? stage ?? layer) ||
      stack[index - 1] !== (stage ?? cors) ||
      stage?.handle !== stageHandle ||
      cors?.handle !== addCors ||
      JSON.parse !== parse ||
      JSON.stringify !== stringify ||
      !settings['x-powered-by'] ||
      settings['json spaces'] ||
      settings['json escape'] ||
      settings['json replacer'] ||
      lower.etagMode(app) !== 'weak' ||
      app.response.json !== json ||
      app.response.status !== status ||
      app.response.send !== send ||
      app.response.set !== set ||
      app.response.end !== end ||
      app.response.writeHead !== writeHead ||
      app.response.setHeader !== setHeader
    )
      return
    const req = parser ? { body: parseJsonText(text) } : getRequest(layer, text, settings, router)
    if (!req || req.body === NOT_PARSED) return
    return invokeJson(fn, req, index, adapters, fields)
  }
}

function invokeJson(fn, req, index, adapters, fields) {
  const res = new JsonReply()
  if (fields) {
    req.cookies = access.unpack(fields, 3)
    res.deferred = true
  }
  try {
    fn(req, res)
    if (res.deferred) {
      res.frame = undefined
      res.cookies = req.cookies
      res.index = index
      res.status = res.code
      process.nextTick(finishLog, res, adapters, fields)
      return res
    }
    return res.head + res.code + res.text
  } catch (error) {
    return { error, body: req.body, cookies: fields && req.cookies, index, status: res.code }
  }
}

// Hold the original request until the same tick as ServerResponse.finish. A changed token
// needs the real request and the serialized result, without re-running the handler.
function finishLog(res, adapters, fields) {
  if (res.resumed) return
  const logger = adapters.logger.capture()
  if (logger) {
    res.logger = logger
    return
  }
  if (adapters.stats) adapters.stats.stack = (adapters.stats.stack ?? 0) + 1
  res.frame = res.head + res.code + res.text
  res.commit?.()
  adapters.write(adapters.logger, fields, res.code, Buffer.byteLength(res.text) + res.extra)
}

// Use Express's matcher for decoding and its stock simple query parser on each access.
function getRequest(layer, url, settings, router) {
  if (settings['query parser fn'] !== querystring.parse || Object.keys(router.params).length || url.includes('#'))
    return
  const i = url.indexOf('?')
  let match
  try {
    match = layer.match(i < 0 ? url : url.slice(0, i))
    if (!match) return
  } catch {
    return // malformed escapes go to Express's error handler
  }
  return new GetRequest(match.params, i < 0 ? '' : url.slice(i + 1))
}

class GetRequest {
  constructor(params, search) {
    this.params = params
    this.search = search
  }
  get query() {
    return querystring.parse(this.search)
  }
}

class JsonReply {
  code = 200
  head = ''
  extra = 0
  status(code) {
    this.code = code
    return this
  }
  json(value) {
    if (value !== null && typeof value === 'object' && splice(this, value)) return this
    this.text = JSON.stringify(value)
    return this
  }
}

// Deep-frozen plain data (Object.freeze on every level, or express.snapshot()) cannot change, so Rust
// keeps typed values and writes them again per response. Anything else serializes in JS.
// ponytail: a frozen value that fails once stays in JS, even if its children are frozen later.
const snapshots = { map: new WeakMap(), rejected: new WeakSet() }

function snapshot(value) {
  const text = JSON.stringify(value)
  if (text === undefined) throw new TypeError('express.snapshot() needs a JSON value')
  const copy = freeze(JSON.parse(text))
  if (copy !== null && typeof copy === 'object') register(copy)
  return copy
}

function snapOf(value) {
  if (value === null || typeof value !== 'object' || isProxy(value) || !Object.isFrozen(value)) return
  const snap = snapshots.map.get(value)
  if (snap || snapshots.rejected.has(value)) return snap
  return register(value) ?? void snapshots.rejected.add(value)
}

function register(value) {
  let text
  const out = { kinds: '', strings: [], numbers: [] }
  try {
    if (!JSON.rawJSON || !encode(value, out)) return
    text = JSON.stringify(value)
  } catch {
    return
  }
  const handle = new JsonSnapshot(out.kinds, out.strings, out.numbers)
  if (!handle.matches(text)) return
  const marker = `-0e${handle.id}`
  const snap = { handle, raw: JSON.rawJSON(marker), extra: Buffer.byteLength(text) - marker.length }
  snapshots.map.set(value, snap)
  return snap
}

function freeze(value) {
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value)) freeze(value[key])
    Object.freeze(value)
  }
  return value
}

// Mirrors the JSON text with \x01 for each string value, \x02 for each number and \x03 for each key.
// False keeps the value in JS.
function encode(value, out) {
  if (typeof value === 'string') {
    out.kinds += '\x01'
    out.strings.push(value)
    return value.isWellFormed()
  }
  if (typeof value === 'number') {
    out.kinds += '\x02'
    out.numbers.push(value)
    return Number.isFinite(value)
  }
  if (value === null || typeof value === 'boolean') {
    out.kinds += String(value)
    return true
  }
  if (!plain(value)) return false
  return Array.isArray(value) ? encodeList(value, out) : encodeObject(value, out)
}

// Frozen, a plain object or array, and only data properties: its JSON can never change.
function plain(value) {
  if (typeof value !== 'object' || isProxy(value) || !Object.isFrozen(value)) return false
  if ('toJSON' in value) return false
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== Array.prototype && proto !== null) return false
  const own = Object.getOwnPropertyDescriptors(value)
  return Object.keys(value).every((key) => 'value' in own[key])
}

function encodeList(value, out) {
  out.kinds += '['
  for (let i = 0; i < value.length; i++) {
    if (i) out.kinds += ','
    const entry = Object.getOwnPropertyDescriptor(value, i)
    if (!entry || !('value' in entry) || !encode(entry.value, out)) return false
  }
  out.kinds += ']'
  return true
}

function encodeObject(value, out) {
  const keys = Object.keys(value)
  out.kinds += '{'
  for (let i = 0; i < keys.length; i++) {
    if (i) out.kinds += ','
    if (!keys[i].isWellFormed()) return false
    out.kinds += '\x03:'
    out.strings.push(keys[i])
    if (!encode(value[keys[i]], out)) return false
  }
  out.kinds += '}'
  return true
}

// Rust writes a snapshot that is a direct property of the reply object. Each property is read
// once, as JSON.stringify would, into a copy that keeps keys and order. A null prototype
// would make V8 use its slow dictionary path, so only __proto__ needs defineProperty.
function splice(res, value) {
  if (Array.isArray(value) || typeof value.toJSON === 'function') return false
  const keys = Object.keys(value)
  if (!keys.some((key) => snapOf(value[key]))) return false
  const copy = {}
  let extra = 0
  let spliced = 0
  for (const key of keys) {
    const v = value[key]
    const snap = snapOf(v)
    // Only immutable fields can be serialized again on a late fallback or marker collision.
    if (res.deferred && !snap && canHaveToJSON(v)) return false
    const item = snap ? snap.raw : v
    if (key === '__proto__') Object.defineProperty(copy, key, { value: item, enumerable: true })
    else copy[key] = item
    if (snap) {
      extra += snap.extra
      spliced++
    }
  }
  res.text = JSON.stringify(copy)
  // User raw JSON can also write -0e: Rust must see exactly the markers spliced here.
  if (count(res.text, '-0e') !== spliced) {
    res.text = JSON.stringify(value)
    return true
  }
  res.extra = extra
  res.head = '\0'
  if (res.deferred) res.source = value
  return true
}

function canHaveToJSON(value) {
  return typeof value === 'function' || (value !== null && typeof value === 'object')
}

function count(text, part) {
  let n = 0
  for (let i = text.indexOf(part); i >= 0; i = text.indexOf(part, i + part.length)) n++
  return n
}

// Adds one native layer to the Rust server. False ends the native run.
function addStage(server, layer, spec, ctx) {
  // A stage that answers without JS would skip the limiter before it (and its count), so the native run ends there.
  if (ctx.limited && ['static', 'cors', 'cache', 'rateLimit'].includes(spec.kind)) return false
  ctx.shaped ||= !['body', 'rateLimit', 'cache'].includes(spec.kind)
  if (spec.kind === 'body') {
    if (!ctx.uv) server.addBody(spec)
  } else if (spec.kind === 'rateLimit' || spec.kind === 'cache') {
    return addInline(server, layer, spec, ctx)
  } else if (spec.kind === 'static') {
    server.addStatic({ ...spec, mount: layer.rawPath.replace(/\/+$/, ''), caseSensitive: ctx.caseSensitive })
    const apps = layer.handle.apps
    apps.set(ctx.app, (apps.get(ctx.app) ?? 0) | (1 << ctx.bit++))
  } else {
    return addReplyStage(server, layer, spec, ctx)
  }
  return true
}

// cors and compression apply to every path only when mounted at '/'. A stage kind the leading run does not take
// (validate, which answers for one route) ends the run instead of being registered as compression.
function addReplyStage(server, layer, spec, ctx) {
  if (layer.rawPath !== '/' || (spec.kind !== 'cors' && spec.kind !== 'compress')) return false
  if (spec.kind === 'cors') {
    server.addCors(spec)
  } else {
    server.addCompress({ ...spec, table: compressibleTypes() })
    layer.handle.apps.add(ctx.app)
  }
  return true
}

// RX-19: these answer before every other native stage, so Rust takes one only while no static, cors or compression
// stage came before it. A limiter behind `trust proxy` keys on req.ip, not the socket address: JS keeps that one.
function addInline(server, layer, spec, ctx) {
  const proxied = spec.kind === 'rateLimit' && ctx.app.get('trust proxy')
  if (layer.rawPath !== '/' || ctx.shaped || proxied) return false
  if (spec.kind === 'cache') server.addCache(spec.store)
  else {
    server.addRateLimit(spec.limiter, spec.message, ctx.app.get('etag fn')?.(spec.message, 'utf8') ?? '')
    ctx.limited = true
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
  policies,
  snapshot,
  jsonRoute,
  offloads,
  static: serveStatic,
  json: bodyStage(express.json, 'application/json', fastJson),
  urlencoded: bodyStage(express.urlencoded, 'application/x-www-form-urlencoded'),
  cors,
  helmet,
  compression,
  rateLimit,
  cache,
  multipart,
  validate,
  registerNative,
}
