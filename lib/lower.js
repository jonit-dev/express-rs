// RX-25: route lowering (Tier 0b). At listen(), the router's routes go to Rust as plain data: path, verbs and the
// handler's source text. Rust parses the source (src/lower/analyzer.rs) and serves a request itself only for a
// handler it proves closure-free and simple, with every earlier layer unable to match the same request.
// This file decides what Rust cannot see: whether the app's settings and the req/res prototypes are Express's own.
const dc = require('node:diagnostics_channel')
const { EventEmitter } = require('node:events')
const http = require('node:http')
const path = require('node:path')
const querystring = require('node:querystring')
const utils = require('express/lib/utils')

// Internal test override on an app, never a user option: true keeps every route in V8.
const kOff = Symbol.for('express-rs.noLower')
const fnToString = Function.prototype.toString
const REPLY_SETTINGS = ['json replacer', 'json spaces', 'json escape']
const OBSERVED = ['http.server.response.created', 'http.server.request.start', 'http.server.response.finish']
const TRACED = ['start', 'end', 'asyncStart', 'asyncEnd', 'error'].map((s) => `tracing:express.router.request:${s}`)

// 'weak', 'strong' or 'off' when `etag fn` is one of Express's; anything else stays in V8.
function etagMode(app) {
  const fn = app.get('etag fn')
  if (fn === utils.wetag) return 'weak'
  if (fn === utils.etag) return 'strong'
  return fn === undefined && app.get('etag') === false ? 'off' : undefined
}

// Every property an object resolves along its prototype chain (down to Object.prototype), by its descriptor.
function snapshot(object) {
  const all = new Map()
  for (let o = object; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
    for (const key of Reflect.ownKeys(o)) if (!all.has(key)) all.set(key, Object.getOwnPropertyDescriptor(o, key))
  }
  all.delete('app')
  return all
}

// What express-rs's req and res resolve to before any user code runs (lib/express.js calls init at load, after its
// own overrides such as the lean res.json). A reply calls many inherited methods (setHeader, end, set, get, status,
// ...): a patch on any of them, on the app's request/response objects or on a prototype above them, must keep the
// route in V8. Comparing against this snapshot is enough: express-rs copies Express's descriptors at load, so a
// later patch of require('express').response cannot reach the requests of an express-rs app.
const base = {}
function init(request, response) {
  base.request = snapshot(request)
  base.response = snapshot(response)
}

function same(actual, original) {
  const now = snapshot(actual)
  return (
    now.size === original.size &&
    [...original].every(([key, d]) => {
      const n = now.get(key)
      return n && n.value === d.value && n.get === d.get && n.set === d.set
    })
  )
}

// The IR reproduces the real Date.now and Math.random, and the reply JSON comes from the real JSON.stringify. Capture
// them at load and require, at listen(), the same plain data property that still prints as the engine's own function
// (a getter, a Proxy, a bound or replaced function fails). A fake installed before load (sinon, jest, seedrandom
// preloads) fails the native check; one installed after load fails the identity check.
const [RealMath, RealDate, RealJSON] = [Math, Date, JSON]
const REAL = [
  [RealMath, 'random', RealMath.random],
  [RealDate, 'now', RealDate.now],
  [RealJSON, 'parse', RealJSON.parse],
  [RealJSON, 'stringify', RealJSON.stringify],
]
const isNative = (fn, name) => fnToString.call(fn) === `function ${name}() { [native code] }`
const unpatched = ([owner, name, fn]) => {
  const d = Object.getOwnPropertyDescriptor(owner, name)
  return d !== undefined && d.value === fn && isNative(fn, name)
}
const globalsIntact = () =>
  [
    ['Math', RealMath],
    ['Date', RealDate],
    ['JSON', RealJSON],
  ].every(([name, real]) => Object.getOwnPropertyDescriptor(globalThis, name)?.value === real) && REAL.every(unpatched)

// `res.type('<ext>')` resolves at compile time from a fixed table (`content_type` in src/lower/analyzer.rs). Express
// asks this mime-types instance at run time, so a replaced function or an edited table entry turns lowering off.
const mime = require(require.resolve('mime-types', { paths: [path.dirname(require.resolve('express/lib/response'))] }))
const realContentType = mime.contentType
const MIME_TABLE = {
  json: 'application/json',
  html: 'text/html',
  htm: 'text/html',
  txt: 'text/plain',
  text: 'text/plain',
  xml: 'application/xml',
  js: 'text/javascript',
  css: 'text/css',
  csv: 'text/csv',
}
const mimeIntact = () =>
  mime.contentType === realContentType && Object.entries(MIME_TABLE).every(([ext, type]) => mime.lookup(ext) === type)

// Settings and runtime hooks that a Rust reply would skip or ignore.
function lowerable(app) {
  try {
    return checks(app)
  } catch {
    return false // a revoked Proxy or a throwing getter on a prototype: stay in V8
  }
}

function checks(app) {
  const router = app.router
  return (
    app[kOff] !== true &&
    globalsIntact() &&
    mimeIntact() &&
    !router.strict &&
    Object.keys(router.params).length === 0 &&
    REPLY_SETTINGS.every((k) => !app.get(k)) &&
    app.get('query parser fn') === querystring.parse &&
    same(app.request, base.request) &&
    same(app.response, base.response) &&
    http.Server.prototype.emit === EventEmitter.prototype.emit &&
    ![...OBSERVED, ...TRACED].some((name) => dc.channel(name).hasSubscribers)
  )
}

// The handler's source when the route has one plain synchronous (req, res) function, else undefined.
function handler(fn) {
  if (typeof fn !== 'function' || fn.length !== 2 || Object.getPrototypeOf(fn) !== Function.prototype) return undefined
  return fnToString.call(fn)
}

function handlerSource(route) {
  return route.stack.length === 1 ? handler(route.stack[0].handle) : undefined
}

// RX-30: `[express.validate({ body }), handler]` lowers too. The schema travels with the handler and Rust answers an
// invalid body with 400 before the middleware or the handler runs. Anything else in the stack keeps the route in V8.
function routeLowering(route) {
  if (route.stack.length === 1) return { source: handler(route.stack[0].handle) }
  const spec = route.stack[0]?.handle?.[NATIVE]
  if (route.stack.length !== 2 || spec?.kind !== 'validate') return {}
  return { source: handler(route.stack[1].handle), validate: spec.text }
}

const NATIVE = Symbol.for('express-rs.native')

// A native body parser at '/': it runs for every later request and may answer (400/413/415) before the route, so
// it is transparent for routing only while Rust keeps a request that could carry a body away from the IR. `json`
// marks the JSON parser, without which a `req.body` read is not sound.
function bodyLayer(layer) {
  const spec = layer.rawPath === '/' ? layer.handle?.[NATIVE] : undefined
  if (spec?.kind !== 'body') return undefined
  return { methods: [], body: true, json: spec.types?.includes('application/json') === true }
}

function layerSpec(layer) {
  const body = bodyLayer(layer)
  if (body) return body
  const route = layer.route
  if (!route) return { methods: [], body: false, json: false } // middleware or a mounted router
  const methods = route.methods._all ? ['*'] : Object.keys(route.methods)
  const { source, validate } = routeLowering(route)
  return {
    path: typeof layer.rawPath === 'string' ? layer.rawPath : undefined,
    methods,
    source,
    validate,
    body: false,
    json: false,
  }
}

// A setting, a param callback or a prototype changed after listen(): the Rust copy may be stale, so stop answering.
function watch(app, server) {
  const stop = () => server.setLowering(false)
  const set = app.set
  const param = app.param
  app.set = function (...args) {
    if (args.length > 1) stop()
    return set.apply(this, args)
  }
  app.param = function (...args) {
    stop()
    return param.apply(this, args)
  }
}

function register(app, server) {
  const etag = etagMode(app)
  if (etag === undefined || !lowerable(app)) return
  const count = server.setLowered({
    etag,
    caseSensitive: Boolean(app.router.caseSensitive),
    layers: app.router.stack.map(layerSpec),
  })
  if (count > 0) watch(app, server)
}

module.exports = { init, register, lowerable, etagMode, handlerSource }
