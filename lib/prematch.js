// RX-15: route pre-match. Express's router tests every layer in order with its path regex, so a
// late route in a large table pays one regex per earlier route. Here each simple route layer
// (literal segments and whole-segment `:params`) answers `match()` through one segment trie per
// router: a path walks the trie once and gets every layer that *could* match. Those still run
// Express's own `match()`, so the result is exact; the rest answer `false` without a regex.
// The candidate set is a pure function of the path, so a `req.url` rewrite, `next('route')`,
// HEAD/OPTIONS and layers added later (unpatched until the next index) all keep Express behavior.
//
// RX-34: compiled route call. Even answering `false` costs a loop turn per layer, which is most of the time of a
// 1,000-route table. An indexed router therefore runs Express's own `handle` on a per-request view of its stack:
// the candidate routes for this path plus every layer the trie does not model, in registration order. A `Guard`
// sits before each view layer and after the last one. A guard answers `false` while the path and the stack are as
// they were; when a handler rewrote `req.url` or added a route, it swaps the rest of the view for the real stack
// from the previous layer on, so the walk continues exactly as Express would.
const kIx = Symbol('express-rs.prematch')
const kRouter = Symbol('express-rs.prematchRouter')
const kPos = Symbol('express-rs.prematchPos')
const kLast = Symbol('express-rs.prematchLast')
// The same parser Router.handle reads the path with, resolved from express's own install like lib/etag.js.
const parseUrl = require(
  require.resolve('parseurl', { paths: [require('node:path').dirname(require.resolve('express'))] }),
)
const kSeen = Symbol('express-rs.prematchSeen')
const kEpoch = Symbol('express-rs.prematchEpoch')

// ponytail: below this many simple routes the regex walk is already cheap; the trie only pays off above it.
const MIN_ROUTES = 8
// ponytail: the view costs about 2 us per request, the walk about 12 ns per layer: they break even near 100 routes.
const MIN_VIEW = 128
const LITERAL = /^[A-Za-z0-9._~-]+$/
const PARAM = /^:[A-Za-z_$][A-Za-z0-9_$]*$/
const UNUSUAL = /[^ -~]/ // anything but printable ASCII

const node = () => ({ lit: new Map(), param: null, ends: [] })

// Segments of a route path Express would read the same way, or null (the layer stays unpatched).
function patternSegments(path, sensitive) {
  if (typeof path !== 'string' || path[0] !== '/') return null
  const segs = path.split('/').slice(1)
  while (segs.length && segs.at(-1) === '') segs.pop() // Express loosens trailing slashes
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i]
    if (PARAM.test(s)) segs[i] = null
    else if (LITERAL.test(s)) segs[i] = sensitive ? s : s.toLowerCase()
    else return null
  }
  return segs
}

// Stamps the layers that could match `path` with a new epoch; returns false when it cannot tell
// (a path Express may match in ways the trie does not model), so every layer runs its regex.
function candidates(ix, path) {
  const epoch = ++ix.epoch
  ix.hit.length = 0
  if (typeof path !== 'string' || path[0] !== '/' || UNUSUAL.test(path)) return false
  const segs = path.split('/')
  let end = segs.length
  while (end > 1 && segs[end - 1] === '') end-- // superset: any trailing slashes
  let level = [ix.root]
  for (let i = 1; i < end && level.length; i++) level = step(level, ix.sensitive ? segs[i] : segs[i].toLowerCase())
  for (const n of level)
    for (const layer of n.ends) {
      layer[kEpoch] = epoch
      ix.hit.push(layer)
    }
  return true
}

// Trie nodes one segment deeper: the literal child and, for a non-empty segment, the param child.
function step(level, seg) {
  const next = []
  for (const n of level) {
    const lit = n.lit.get(seg)
    if (lit) next.push(lit)
    if (n.param && seg !== '') next.push(n.param)
  }
  return next
}

function insert(ix, layer, segs) {
  let n = ix.root
  for (const s of segs) {
    if (s === null) {
      n.param ??= node()
      n = n.param
    } else {
      if (!n.lit.has(s)) n.lit.set(s, node())
      n = n.lit.get(s)
    }
  }
  n.ends.push(layer)
  layer[kIx] = ix
  layer[kEpoch] = 0
  layer.match = fastMatch
}

function fastMatch(path) {
  const ix = this[kIx]
  if (path !== ix.lastPath) {
    ix.known = candidates(ix, path)
    ix.lastPath = path
  }
  return !ix.known || this[kEpoch] === ix.epoch ? Object.getPrototypeOf(this).match.call(this, path) : false
}

// Placed in a view stack between layers: `layer.route` is undefined and `match` never matches.
class Guard {
  constructor(view, real, len, path, prev) {
    this.view = view
    this.real = real
    this.len = len
    this.path = path
    this.prev = prev // stack index of the view layer before this guard
    this.pos = view.length // where this guard sits in the view
  }

  match(path) {
    if (path !== this.path || this.real.length !== this.len) {
      const view = this.view
      view.length = this.pos + 1
      for (let i = this.prev + 1; i < this.real.length; i++) view.push(this.real[i])
      view.push(new Guard(view, this.real, this.real.length, path, this.real.length - 1)) // a route added later
    }
    return false
  }
}

// The layers of `real` that can match `path`, in order, with guards. `ix.hit` holds the trie's candidates.
function buildView(ix, real, path) {
  const hit = ix.hit.sort((a, b) => a[kPos] - b[kPos])
  const fixed = ix.fixed
  const view = []
  let prev = -1
  let stale = false
  const push = (layer) => {
    if (real[layer[kPos]] !== layer) stale = true // the stack changed in place since index()
    if (prev >= 0) view.push(new Guard(view, real, ix.len, path, prev))
    view.push(layer)
    prev = layer[kPos]
  }
  let h = 0
  for (let f = 0; f < fixed.length; f++) {
    while (h < hit.length && hit[h][kPos] < fixed[f][kPos]) push(hit[h++])
    push(fixed[f])
  }
  while (h < hit.length) push(hit[h++])
  view.push(new Guard(view, real, ix.len, path, prev))
  return stale ? null : view
}

// Installed as `router.handle` on an indexed router. The original handle runs on a view that shares everything with
// the router (`params`, `mergeParams`, ...) except `stack`. The trie runs per request, on the real path.
function viewHandle(req, res, done) {
  const ix = this[kRouter]
  const handle = Object.getPrototypeOf(this).handle
  const path = this.stack.length === ix.len && this.stack[ix.len - 1] === ix.last && done && pathname(req)
  if (!path || !candidates(ix, path)) return handle.call(this, req, res, done)
  ix.lastPath = path // the layers' own match() calls reuse this answer within the request
  ix.known = true
  const stack = buildView(ix, this.stack, path)
  if (!stack) return handle.call(this, req, res, done)
  const view = Object.create(this)
  view.stack = stack
  return handle.call(view, req, res, done)
}

function pathname(req) {
  try {
    return parseUrl(req).pathname
  } catch {
    return undefined
  }
}

const isRouter = (fn) => typeof fn === 'function' && Array.isArray(fn.stack) && typeof fn.handle === 'function'

function index(router, seen) {
  if (seen.has(router)) return
  seen.add(router)
  router[kSeen] = router.stack.length
  router[kLast] = router.stack.at(-1)
  const ix = {
    root: node(),
    sensitive: Boolean(router.caseSensitive),
    lastPath: undefined,
    known: false,
    epoch: 0,
    hit: [], // the candidates of the last path, filled by candidates()
    fixed: [], // layers the trie does not model, in stack order
    len: router.stack.length,
    last: router.stack.at(-1),
  }
  const simple = []
  for (const [i, layer] of router.stack.entries()) {
    layer[kPos] = i
    const segs = layer.route && patternSegments(layer.rawPath, ix.sensitive)
    if (segs) {
      simple.push([layer, segs])
      continue
    }
    ix.fixed.push(layer)
    if (!layer.route && isRouter(layer.handle)) index(layer.handle, seen)
  }
  if (simple.length < MIN_ROUTES) return
  for (const [layer, segs] of simple) insert(ix, layer, segs)
  if (simple.length < MIN_VIEW) return
  router[kRouter] = ix
  router.handle = viewHandle
}

// Called per request: re-index only when the app's top-level stack changed length or its last layer.
function prematch(app) {
  const router = app.router
  if (router[kSeen] !== router.stack.length || router[kLast] !== router.stack.at(-1)) index(router, new Set())
}

// RX-21: the route paths of an app made only of simple routes, or null. The libuv lane answers a 404 natively
// for a path none of them can match; any other layer (middleware, mounted router, splat, regex) could answer it.
function simplePaths(router) {
  const paths = []
  for (const layer of router.stack) {
    if (!layer.route || !patternSegments(layer.rawPath, false)) return null
    paths.push(layer.rawPath)
  }
  return paths
}

module.exports = { prematch, simplePaths }
