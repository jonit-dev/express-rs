// RX-25: route lowering (Tier 0b). At listen(), the router's routes go to Rust as plain data: path, verbs and the
// handler's source text. Rust parses the source (src/lower/analyzer.rs) and serves a request itself only for a
// handler it proves closure-free and simple, with every earlier layer unable to match the same request.
// This file decides what Rust cannot see: whether the app's settings and the req/res prototypes are Express's own.
const dc = require('node:diagnostics_channel')
const { EventEmitter } = require('node:events')
const http = require('node:http')
const querystring = require('node:querystring')
const util = require('node:util')
const express = require('express')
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

// What express-rs's req and res resolve to before any user code runs (lib/express.js calls init at load). A reply
// calls many inherited methods (setHeader, end, set, get, status, ...): a patch on any of them, on the app's
// request/response objects or on a prototype above them, must keep the route in V8.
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

function descriptor(object, key) {
  for (let o = object; o; o = Object.getPrototypeOf(o)) {
    const d = Object.getOwnPropertyDescriptor(o, key)
    if (d) return d
  }
}

// True when the app resolves every method of Express's req/res to Express's own function (no patch by the user).
function intact(actual, original) {
  return Reflect.ownKeys(original).every((key) => {
    const a = descriptor(actual, key)
    const o = Object.getOwnPropertyDescriptor(original, key)
    return a?.value === o.value && a?.get === o.get
  })
}

// The IR reproduces the real Date.now and Math.random. Capture them at load and require the same plain data property
// (no getter, no Proxy, no bound or replaced function) at listen(), so a mock or a spy keeps the route in V8.
const [RealMath, RealDate] = [Math, Date]
const REAL = [
  [RealMath, 'random', RealMath.random],
  [RealDate, 'now', RealDate.now],
]
const unpatched = ([owner, name, fn]) => {
  const d = Object.getOwnPropertyDescriptor(owner, name)
  return d !== undefined && d.value === fn && !util.types.isProxy(owner[name])
}
const globalsIntact = () => {
  const m = Object.getOwnPropertyDescriptor(globalThis, 'Math')
  const d = Object.getOwnPropertyDescriptor(globalThis, 'Date')
  return m?.value === RealMath && d?.value === RealDate && REAL.every(unpatched)
}

// Settings and runtime hooks that a Rust reply would skip or ignore.
function lowerable(app) {
  const router = app.router
  return (
    app[kOff] !== true &&
    globalsIntact() &&
    !router.strict &&
    Object.keys(router.params).length === 0 &&
    REPLY_SETTINGS.every((k) => !app.get(k)) &&
    app.get('query parser fn') === querystring.parse &&
    intact(app.request, express.request) &&
    intact(app.response, express.response) &&
    same(app.request, base.request) &&
    same(app.response, base.response) &&
    http.Server.prototype.emit === EventEmitter.prototype.emit &&
    ![...OBSERVED, ...TRACED].some((name) => dc.channel(name).hasSubscribers)
  )
}

// The handler's source when the route has one plain synchronous (req, res) function, else undefined.
function handlerSource(route) {
  if (route.stack.length !== 1) return undefined
  const fn = route.stack[0].handle
  if (typeof fn !== 'function' || fn.length !== 2 || Object.getPrototypeOf(fn) !== Function.prototype) return undefined
  return fnToString.call(fn)
}

function layerSpec(layer) {
  const route = layer.route
  if (!route) return { methods: [] } // middleware or a mounted router: it may answer any request
  const methods = route.methods._all ? ['*'] : Object.keys(route.methods)
  return {
    path: typeof layer.rawPath === 'string' ? layer.rawPath : undefined,
    methods,
    source: handlerSource(route),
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

module.exports = { init, register }
