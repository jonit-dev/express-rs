// express-rs entry: real express@5 (router, req/res helpers, finalhandler) on a Rust HTTP core.
const dc = require('node:diagnostics_channel')
const { EventEmitter } = require('node:events')
const http = require('node:http')
require('./panic') // first: guards the addon before anything calls it
require('./etag') // before express: it captures the etag module at load
require('./memo') // before express: response.js copies utils.setCharset at load
const express = require('express')
const { RustServer, UvServer } = require('../index.js')
const { drive, hasQueuedReply, runReplies } = require('./batch')
const { pickLane } = require('./lane')
const { IncomingMessage } = require('./request')
const { ServerResponse } = require('./response')
const { leanJson, stockEtag } = require('./json')
const native = require('./native')
const { cookieParser, accessLog } = require('./access')
const lower = require('./lower')
const { compile } = require('./pipeline')
const { prematch } = require('./prematch')
const { scope } = require('./context')
const { prepareTls } = require('./tls')
const { UpgradeSocket } = require('./socket')
const wsApi = require('./ws')
const { inject, injectProtos } = require('./inject')
const { deferEtagFor, canDeferEtag } = require('./etag')
const { jobOf, isolateCount, joinPool, Pool } = require('./workers')

// Express's req/res methods, re-parented onto the Rust-backed facades.
const request = Object.create(IncomingMessage.prototype, Object.getOwnPropertyDescriptors(express.request))
const response = Object.create(ServerResponse.prototype, Object.getOwnPropertyDescriptors(express.response))

// RX-29: a request with no validator header cannot be fresh, so a send() on it leaves its default ETag to Rust: the body is
// hashed where it is written, off the V8 thread. Every other case (conditional request, HEAD, a custom etag) hashes in JS.
const { send: expressSend, set: expressSet, setHeader: expressSetHeader } = response
response.send = function send(body) {
  // A string or binary body only: any other body goes through res.json() (user code; the lean json defers on its own).
  if (
    (typeof body !== 'string' && !ArrayBuffer.isView(body)) ||
    this.set !== expressSet || // Express calls set('ETag', value): a patched set()/setHeader() must get the real value
    this.setHeader !== expressSetHeader ||
    !stockEtag(this) ||
    this.hasHeader('etag') ||
    !canDeferEtag(this)
  ) {
    return expressSend.call(this, body)
  }
  deferEtagFor(this)
  try {
    return expressSend.call(this, body)
  } finally {
    deferEtagFor(null)
  }
}
response.json = leanJson(response)

// Express's `ip` getter runs `proxyaddr(req, trust)`, which parses `x-forwarded-for` through `forwarded()` even when
// `trust` refuses the first hop, where the answer is always the socket address. Answer that case directly: same value,
// no header parse. It asks the same compiled `trust proxy fn` Express does, so a function, `true` or a list keeps
// Express's getter in charge (`ip` and `ips` cannot disagree).
const expressIp = Object.getOwnPropertyDescriptor(request, 'ip')
Object.defineProperty(request, 'ip', {
  ...expressIp,
  get() {
    const trust = this.app.get('trust proxy fn')
    const addr = this.socket.remoteAddress
    return trust === undefined || trust(addr, 0) === false ? addr : expressIp.get.call(this)
  },
})

// RX-30: a request that carries neither validator header cannot be fresh. While nobody has replaced, enumerated or
// written `req.headers` (reads are fine), one Rust flag answers that, instead of `fresh()` reading both headers across the FFI.
const expressFresh = Object.getOwnPropertyDescriptor(request, 'fresh')
Object.defineProperty(request, 'fresh', {
  ...expressFresh,
  get() {
    return this._noValidators ? false : expressFresh.get.call(this)
  },
})

// Last: the snapshot must include the overrides above, so lowering can tell a user patch from them.
lower.init(request, response)

const handles = new WeakSet()

function createApplication() {
  const app = express()
  const own = (proto) =>
    Object.create(proto, { app: { configurable: true, enumerable: true, writable: true, value: app } })
  app.request = own(request)
  app.response = own(response)
  app.listen = listen
  app.inject = inject
  app.ws = ws
  const use = app.use
  app.use = function (...args) {
    // A mounted sub-app is opaque to the router (Express wraps it): remember it, to find its ws routes.
    this._subApps ??= []
    for (const a of args.flat()) if (wsApi.isApp(a)) this._subApps.push(a)
    return use.apply(this, args)
  }
  // Mark the first read of Express's lazy app.router, so listen() can tell whether it exists yet.
  const router = Object.getOwnPropertyDescriptor(app, 'router')
  Object.defineProperty(app, 'router', {
    ...router,
    get() {
      this[Symbol.for('express-rs.routerMade')] = true
      return router.get.call(this)
    },
  })
  // http.createServer(app) (supertest(app)) and app.inject() hand over non-Rust req/res: serve on matching prototypes.
  const handle = app.handle
  app.handle = function (req, res, cb) {
    return handle.call(targetApp(this, req), req, res, cb)
  }
  handles.add(app.handle)
  return app
}

// The app as seen by Node http or inject requests: same router and settings, matching req/res prototypes.
const kNodeView = Symbol('express-rs.nodeView')
const kInjectView = Symbol('express-rs.injectView')
function targetApp(app, req) {
  if (req instanceof IncomingMessage) return app
  if (req?.isLightMyRequest) return app[kInjectView] ?? makeView(app, kInjectView, injectProtos())
  return app[kNodeView] ?? makeView(app, kNodeView, express)
}
function makeView(app, key, protos) {
  const view = Object.create(app)
  const own = (proto) =>
    Object.create(proto, { app: { configurable: true, enumerable: true, writable: true, value: view } })
  view.request = own(protos.request)
  view.response = own(protos.response)
  view[key] = view
  Object.defineProperty(app, key, { value: view })
  return view
}

// Listening servers stay reachable until close(), like libuv handles keep http.Server alive.
const listening = new Set()

class Server extends EventEmitter {
  constructor(app, tls = false, isolates = 1) {
    super()
    // Reached through emit only when a library (socket.io's engine.io) or a patched http.Server emit owns 'request'.
    this._app = app
    this._onRequest = (req, res) => app(req, res)
    this.on('request', this._onRequest)
    this.listening = false
    this._tls = tls
    this._address = null
    this._aborts = new Map()
    this._nextAbortId = 0
    const uv = pickLane(app, native.offloads(app), tls, isolates) === 'uv'
    this._uv = uv // the libuv lane hands upgraded sockets their input on its own stack (RX-18)
    this._native = uv ? new UvServer() : new RustServer()
    this._native.setAbortHandler((id) => {
      const req = this._aborts.get(id)
      if (req) {
        this._aborts.delete(id)
        req._clientGone()
      }
    })
    const ctx = scope() // listen() runs inside the caller's async context: every request callback inherits it
    const json = handles.has(app.handle) && native.jsonRoute(app, this._native, uv)
    const one = (handle, word, url, lo, hi, failure) =>
      ctx.runInAsyncScope(dispatch, undefined, this, app, handle, word, url, lo, hi, failure)
    // napi_make_callback already enters the listen context on libuv. Tokio enters via a TSFN.
    const frame = (text) => {
      if (observed(this)) return
      return uv ? json(text) : ctx.runInAsyncScope(json, undefined, text)
    }
    // The Tokio lane hands over every request queued since its last entry (RX-23), one batch per loop turn
    // (lib/batch.js); the uv lane one at a time.
    if (uv) this._native.setFallback(json ? uvEntry(frame, one) : (...args) => runReplies(one, ...args))
    else {
      const run = (batch) => (Array.isArray(batch[0]) ? jsonBatch(queue, batch, frame, one) : runBatch(batch, one))
      const queue = this._native.setFallback((batch) => drive(queue, run, batch))
    }
    native.registerNative(app, this._native, uv)
    this._pipelineStats = app[Symbol.for('express-rs.pipelineStats')]
    if (handles.has(app.handle) && app[Symbol.for('express-rs.routerMade')]) {
      this._pipeline = compile(app, native.policies, this._pipelineStats)
    }
    // Rust looks for upgrade requests only once somebody listens for them (no cost to servers without a listener).
    this._enableUpgrade = () => {
      if (this._upgrading) return
      this._upgrading = true
      this._native.setUpgrade((handle, word, url, lo, hi) =>
        ctx.runInAsyncScope(upgrade, undefined, this, handle, word, url, lo, hi),
      )
    }
    this.on('newListener', (event) => {
      // A library's 'request' listener (engine.io) answers for the app: the uv lane's Tier 0 must not answer first.
      if (event === 'request') {
        this._native.bypassTier0?.()
        this._native.setLowering(false) // a lowered route would answer before the listener
      }
      if (event === 'upgrade') this._enableUpgrade()
    })
  }
  _watchAbort(req) {
    const id = (this._nextAbortId + 1) >>> 0 || 1
    this._nextAbortId = id
    this._aborts.set(id, req)
    return id
  }
  _unwatchAbort(id) {
    this._aborts.delete(id)
  }
  address() {
    return this._address
  }
  // socket.io tells a server from its options by `srv.listen`. app.listen() has bound this one already, as in Node.
  listen() {
    throw Object.assign(new Error('Listen method has been called more than once without closing.'), {
      code: 'ERR_SERVER_ALREADY_LISTEN',
    })
  }
  // Like Node: stop accepting now; 'close' and cb fire once in-flight requests have finished.
  close(cb) {
    const wasListening = this.listening
    this.listening = false
    this._native.close()
    if (!wasListening) {
      const err = new Error('Server is not running.')
      err.code = 'ERR_SERVER_NOT_RUNNING'
      if (cb) process.nextTick(cb, err)
      return this
    }
    // setImmediate: after the poll phase that delivers this server's last response to an in-process client.
    // If an abort TSFN is still pending in the next poll phase, defer one tick before clearing `_aborts` and emitting 'close'.
    const drain = (hops = 0) => {
      if (this._aborts.size > 0 && hops < 4) return setImmediate(drain, hops + 1)
      this._aborts.clear()
      listening.delete(this)
      this._wsHub?.queue.close() // breaks the cycle between the hub's wake function and its JS owner
      this.emit('close')
      if (cb) cb()
    }
    let pending = this._pool ? 2 : 1 // our own drain, and the worker isolates' (RX-28)
    const one = () => --pending === 0 && setImmediate(drain)
    this._native.onDrained(one)
    this._pool?.close(one)
    return this
  }
  closeIdleConnections() {
    this._native.closeIdleConnections()
    this._pool?.send('closeIdleConnections')
  }
  closeAllConnections() {
    this._native.closeAllConnections()
    this._pool?.send('closeAllConnections')
  }
  // No idle-socket timeout (Node's default is 0, off); kept for API compatibility.
  setTimeout() {
    return this
  }
  ref() {
    this._native.setRef(true)
    return this
  }
  unref() {
    this._native.setRef(false)
    return this
  }
}

// Node's server timeouts (ms): the getter returns what was set, the setter reaches Rust.
const TIMEOUTS = { keepAliveTimeout: 5000, keepAliveTimeoutBuffer: 1000, headersTimeout: 60000, requestTimeout: 300000 }
for (const [name, initial] of Object.entries(TIMEOUTS)) {
  const key = Symbol(name)
  Object.defineProperty(Server.prototype, name, {
    get() {
      return this[key] ?? initial
    },
    set(ms) {
      this[key] = ms
      this._native.setTimeoutMs(name, Math.max(0, Math.min(Number(ms) || 0, 0xffffffff)))
    },
  })
}

// The same diagnostics_channel messages node:http publishes (APM tools subscribe to them).
const created = dc.channel('http.server.response.created')
const started = dc.channel('http.server.request.start')
const finished = dc.channel('http.server.response.finish')

// Each check is one property read when nobody subscribes.
function publish(server, req, res) {
  if (created.hasSubscribers) created.publish({ request: req, response: res })
  if (started.hasSubscribers) started.publish({ request: req, response: res, socket: req.socket, server })
  if (finished.hasSubscribers)
    res.once('finish', () => finished.publish({ request: req, response: res, socket: req.socket, server }))
}

// req/res start life with the app's prototypes, so express's per-request Object.setPrototypeOf
// is a no-op and every request object keeps one hidden class (no map transition per request).
const kShapes = Symbol('express-rs.shapes')
function shapes(app) {
  const s = app[kShapes]
  if (s && s.request === app.request && s.response === app.response) return s
  // Function declarations, not arrows: Reflect.construct needs a constructor as new.target.
  function Req() {}
  function Res() {}
  Req.prototype = app.request
  Res.prototype = app.response
  const next = { request: app.request, response: app.response, Req, Res }
  Object.defineProperty(app, kShapes, { value: next, configurable: true, writable: true })
  return next
}

// One request that throws before its handler's own try/catch must not strand the rest of the batch.
// RX-27: the batch is flat, STRIDE values per request: handle, head word, url, header bloom (low, high).
const STRIDE = 5
function runBatch(batch, one) {
  for (let i = 0; i < batch.length; i += STRIDE) {
    const handle = batch[i]
    try {
      one(handle, batch[i + 1], batch[i + 2], batch[i + 3], batch[i + 4])
    } catch (err) {
      // Fail unanswered requests now so they cannot wait for GC and hold up server.close().
      try {
        if (!hasQueuedReply(handle)) handle.reply(500, '', 'Internal Server Error')
      } catch {}
      process.nextTick(() => {
        throw err
      })
    }
  }
}

function observed(server) {
  return (
    created.hasSubscribers ||
    started.hasSubscribers ||
    finished.hasSubscribers ||
    http.Server.prototype.emit !== EventEmitter.prototype.emit ||
    server._events.request !== server._onRequest
  )
}

function uvEntry(frame, one) {
  let failure
  const commit = () => {
    failure = undefined
  }
  return (handle, ...args) => {
    if (typeof handle === 'string') {
      if (failure) return
      const result = frame(handle)
      if (typeof result !== 'object') return result
      // Rust immediately calls back with the untouched request on this same stack.
      failure = result
      if (result.deferred) {
        result.commit = commit
        return result
      }
      return
    }
    const error = failure
    if (error?.deferred) error.resumed = true
    failure = undefined
    return runReplies(one, handle, ...args, error)
  }
}

function jsonBatch(queue, [texts, handles], frame, one) {
  const replies = new Array(texts.length)
  let deferred = false
  for (let i = 0; i < texts.length; i++) {
    const result = frame(texts[i])
    if (typeof result === 'string') replies[i] = result
    else if (result?.deferred) {
      replies[i] = result
      deferred = true
    } else {
      replies[i] = null
      one(...queue.resumeJson(handles, i), result)
    }
  }
  if (deferred) process.nextTick(flushDeferred, queue, handles, replies, one)
  else queue.flushJson(handles, replies)
}

function flushDeferred(queue, handles, replies, one) {
  for (let i = 0; i < replies.length; i++) {
    const reply = replies[i]
    if (!reply?.deferred) continue
    replies[i] = reply.frame ?? null
    if (!reply.frame) one(...queue.resumeJson(handles, i), reply)
  }
  queue.flushJson(handles, replies)
}

// Re-enter at the route with the real request. Preserve body mutations
// and closure effects by replacing only this request's route call.
function resumeRoute(app, req, res, failure) {
  const { index, body, error, status } = failure
  const router = Object.create(app.router)
  router.stack = app.router.stack.slice()
  if (failure.logger) {
    const logger = Object.create(router.stack[index - 1])
    logger.handle = failure.logger
    router.stack[index - 1] = logger
  }
  const layer = Object.create(router.stack[index])
  layer.handle = () => {
    req.body = body
    if (failure.cookies) req.cookies = failure.cookies
    res.statusCode = status
    if (failure.deferred && failure.head) return res.json(failure.source)
    if (failure.deferred) return res.type('json').send(failure.text)
    throw error
  }
  router.stack[index] = layer
  const view = Object.create(app, { router: { value: router } })
  app.handle.call(view, req, res)
}

function dispatch(server, app, handle, word, url, lo, hi, failure) {
  const s = shapes(app)
  const req = Reflect.construct(IncomingMessage, [handle, word, url, lo, hi], s.Req)
  const res = Reflect.construct(ServerResponse, [handle, req], s.Res)
  req._server = server
  req.res = res // Express sets it too, later; the RX-07 abort path may need it first
  const pipeline = server._pipeline && !observed(server)
  publish(server, req, res)
  if (app.router) prematch(app)
  try {
    // OpenTelemetry's http instrumentation patches http.Server.prototype.emit and opens the request span
    // there: when it did, enter through it. Otherwise call the app directly, as before.
    if (failure) resumeRoute(app, req, res, failure)
    else if (http.Server.prototype.emit !== EventEmitter.prototype.emit)
      http.Server.prototype.emit.call(server, 'request', req, res)
    else if (server._events.request !== server._onRequest) server.emit('request', req, res)
    else if (pipeline) server._pipeline(req, res)
    else app(req, res)
  } catch (err) {
    if (!res.writableEnded) {
      res.statusCode = 500
      res.end()
    }
    process.nextTick(() => {
      throw err
    })
  }
}

// RX-33: `app.ws(path, ...)` and `router.ws(path, ...)`. A ws route is a GET route on `<path>/.websocket` (as in
// express-ws); an upgrade request runs through the app's router with that url, and the first ws handler answers the
// handshake in Rust (`accept`). A reply from anything else refuses it; an unmatched path goes to 'upgrade' listeners.
let wsUsed = false
function ws(path, ...handlers) {
  wsUsed = true
  for (const server of listening) server._enableUpgrade()
  return wsApi.route.call(this, path, handlers)
}

if (!express.Router.prototype.ws) express.Router.prototype.ws = ws

const noop = () => {}
function refuse(server, req, status) {
  if (req._gone) return // the client left while middleware waited: nothing to answer
  req._unwatchAbort() // Rust reports no disconnect for an upgraded request
  const socket = new UpgradeSocket(req, server)
  if (!socket._raw) return // the client left
  socket.on('error', noop)
  socket.once('finish', socket.destroy)
  socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
}

// A response that sends nothing: a reply refuses the handshake, once, with its status (`req.ws` open: close 1011).
function refusal(server, req) {
  const res = new http.ServerResponse(req)
  const mark = (name) => Object.defineProperty(res, name, { value: true, configurable: true })
  res.writeHead = function (status) {
    if (typeof status === 'number') this.statusCode = status
    mark('headersSent')
    return this
  }
  res.write = () => true
  res.flushHeaders = noop
  res.end = function () {
    if (req._refused) return this
    req._refused = true
    mark('headersSent')
    mark('writableEnded')
    if (req.ws) req.ws.close(1011)
    else refuse(server, req, this.statusCode)
    return this
  }
  return res
}

// True: the app's router has the request. False: it is no WebSocket handshake.
function wsUpgrade(server, handle, word, url, lo, hi) {
  if (handle.method !== 'GET' || handle.header('upgrade')?.toLowerCase() !== 'websocket') return false
  const app = server._app
  const req = Reflect.construct(IncomingMessage, [handle, word ?? 255, url ?? handle.url, lo, hi], shapes(app).Req)
  req._server = server
  req.upgrade = true
  req[wsApi.handshake] = true
  const res = refusal(server, req)
  req.originalUrl = req.url
  req.url = wsApi.url(req.url)
  app.handle(req, res, (err) => {
    if (req._refused || req._gone) return
    if (req.ws) return err ? req.ws.close(1011) : undefined
    req._unwatchAbort()
    if (!err && server.listenerCount('upgrade')) emitUpgrade(server, handle, word, url, lo, hi)
    else refuse(server, req, err ? 500 : 404)
  })
  return true
}

function upgrade(server, handle, word, url, lo, hi) {
  if (wsUsed && wsApi.hasWs(server._app) && wsUpgrade(server, handle, word, url, lo, hi)) return
  emitUpgrade(server, handle, word, url, lo, hi)
}

// RX-18: a request with `Connection: upgrade` becomes the 'upgrade' event: (req, socket, head).
// The bytes the client sent behind its request head reach the socket as its first data, so `head` is empty.
const NO_HEAD = Buffer.alloc(0)
function emitUpgrade(server, handle, word, url, lo, hi) {
  // The Tokio lane's upgrade call passes the handle alone: code 255 reads the method getter (an upgrade is HTTP/1.1, no body).
  const req = new IncomingMessage(handle, word ?? 255, url ?? handle.url, lo, hi)
  req._server = server
  req.upgrade = true
  const socket = new UpgradeSocket(req, server)
  if (!socket._raw) return // the client left before the 'upgrade' event
  req.socket = socket
  if (!server.emit('upgrade', req, socket, NO_HEAD)) socket.destroy() // nobody listens now: Node closes the socket
}

// Options of net.Server#listen that bind something other than a TCP port, or a socket flag the native listener lacks.
// Each one throws: a service that asked for a socket path must not end up on a public TCP port (fail closed).
const UNSUPPORTED_LISTEN = ['path', 'fd', 'handle', '_handle', 'readableAll', 'writableAll']

function unsupportedListen(what) {
  const msg = `app.listen(${what}) is not supported: express-rs listens on a TCP port only (port, host, { port, host, tls, workers, signal })`
  return Object.assign(new TypeError(msg), { code: 'ERR_RX_UNSUPPORTED_LISTEN' })
}

// The port as Node reads it: undefined and null give an ephemeral port; a non-numeric string is a pipe or unix path.
function toPort(port) {
  if (port == null) return 0
  if (typeof port === 'string' && Number.isNaN(Number(port))) throw unsupportedListen(`'${port}'`)
  if (typeof port !== 'number' && typeof port !== 'string') throw unsupportedListen(typeof port)
  const n = String(port).trim() === '' ? NaN : Number(port) // Node rejects an empty or blank string too
  if (Number.isInteger(n) && n >= 0 && n <= 65535) return n
  throw Object.assign(new RangeError(`Port should be >= 0 and < 65536. Received ${port}.`), {
    code: 'ERR_SOCKET_BAD_PORT',
  })
}

function listenOptions(opts) {
  const bad = UNSUPPORTED_LISTEN.find((k) => opts[k] !== undefined)
  if (bad) throw unsupportedListen(`{ ${bad} }`)
  if (opts.ipv6Only) throw unsupportedListen('{ ipv6Only: true }')
  const { signal } = opts // Node's validateAbortSignal: checked before anything binds
  if (signal !== undefined && (signal === null || typeof signal !== 'object' || !('aborted' in signal))) {
    throw Object.assign(new TypeError('The "options.signal" property must be an instance of AbortSignal'), {
      code: 'ERR_INVALID_ARG_TYPE',
    })
  }
}

// (port), (port, host), (port, host, backlog), (port, backlog), (options), (port, options), (port, host, options),
// each with an optional trailing callback. `backlog` and `exclusive` are accepted and ignored: the listen queue is fixed at 511.
function parseListenArgs(args) {
  const cb = typeof args.at(-1) === 'function' ? args.pop() : undefined
  const [first, second, third] = args
  const opts = [first, second, third].find((a) => a && typeof a === 'object') ?? {}
  listenOptions(opts)
  const fromOpts = opts === first
  const port = toPort(fromOpts ? opts.port : first)
  const host = fromOpts || typeof second !== 'string' ? opts.host : second
  const { tls, workers, signal } = opts
  return { port, host: typeof host === 'string' ? host : undefined, tls, workers, signal, cb }
}

function attachListenCallback(server, cb) {
  const onListen = () => {
    server.removeListener('error', onErr)
    cb.call(server)
  }
  const onErr = (err) => {
    server.removeListener('listening', onListen)
    cb.call(server, err)
  }
  server.once('listening', onListen)
  server.once('error', onErr)
}

function listenError(e, hasTls) {
  const ownCode = e.code && e.code !== 'GenericFailure' ? e.code : undefined
  const code = ownCode ?? (/in use|only one usage/i.test(e.message) ? 'EADDRINUSE' : 'ELISTEN')
  return hasTls || ownCode
    ? Object.assign(e instanceof Error ? e : new Error(String(e)), { code })
    : Object.assign(new Error(`listen ${e.message}`), { code })
}

function abortedListen(server) {
  server._native.close()
  process.nextTick(() => server.emit('close'))
  return server
}

// `signal` of listen(): aborting it closes the server, like server.close().
function closeOnAbort(server, signal) {
  if (!signal) return
  const onAbort = () => server.close()
  signal.addEventListener('abort', onAbort, { once: true })
  server.once('close', () => signal.removeEventListener('abort', onAbort))
}

// app.listen([port[, host]][, cb]) or app.listen({ port, host, tls }[, cb]), like http/https.Server#listen.
function listen(...args) {
  const parsed = parseListenArgs(args)
  const { tls, cb } = parsed
  const job = jobOf() // set when a workers pool started this thread: it binds the pool's port
  const hasTls = tls !== undefined
  const isolates = isolateCount(parsed.workers, hasTls)
  const { port, host, isolates: poolSize = isolates } = job ?? parsed
  const server = new Server(this, hasTls, poolSize)
  if (cb) attachListenCallback(server, cb) // this = server, as Node and Express do
  if (parsed.signal?.aborted) return abortedListen(server) // Node binds nothing and emits 'close'
  try {
    if (hasTls) {
      const spec = prepareTls(tls)
      try {
        server._address = server._native.listenTls(port, host, spec)
      } finally {
        if (tls.passphrase !== undefined) spec.key.fill(0)
      }
    } else {
      server._address = server._native.listen(port, host, isolates > 1 || job !== null)
    }
    // A pool that cannot start throws here, so the catch below closes the socket before the server counts as listening.
    if (isolates > 1) server._pool = new Pool(server, isolates - 1, { port: server._address.port, host, isolates })
    server.listening = true
    listening.add(server)
    if (wsUsed) server._enableUpgrade()
    if (job) joinPool(server)
    closeOnAbort(server, parsed.signal)
    if (server._pool)
      server._pool.ready(() => server.listening && server.emit('listening')) // not after an early close()
    else process.nextTick(() => server.emit('listening'))
  } catch (e) {
    server._native.close()
    server._aborts.clear()
    const err = listenError(e, hasTls)
    process.nextTick(() => server.emit('error', err))
  }
  return server
}

module.exports = Object.assign(createApplication, express, {
  request,
  response,
  static: native.static,
  json: native.json,
  urlencoded: native.urlencoded,
  cors: native.cors,
  helmet: native.helmet,
  cookieParser,
  accessLog,
  snapshot: native.snapshot,
  compression: native.compression,
  rateLimit: native.rateLimit,
  cache: native.cache,
  multipart: native.multipart,
  validate: native.validate,
})
