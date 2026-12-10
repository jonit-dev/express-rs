// RX-15: route pre-match. Express's router tests every layer in order with its path regex, so a
// late route in a large table pays one regex per earlier route. Here each simple route layer
// (literal segments and whole-segment `:params`) answers `match()` through one segment trie per
// router: a path walks the trie once and gets every layer that *could* match. Those still run
// Express's own `match()`, so the result is exact; the rest answer `false` without a regex.
// The candidate set is a pure function of the path, so a `req.url` rewrite, `next('route')`,
// HEAD/OPTIONS and layers added later (unpatched until the next index) all keep Express behavior.
const kIx = Symbol('express-rs.prematch')
const kSeen = Symbol('express-rs.prematchSeen')

// ponytail: below this many simple routes the regex walk is already cheap; the trie only pays off above it.
const MIN_ROUTES = 8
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

function candidates(ix, path) {
  // A path Express may match in ways the trie does not model: no filtering.
  if (typeof path !== 'string' || path[0] !== '/' || UNUSUAL.test(path)) return null
  const segs = path.split('/')
  let end = segs.length
  while (end > 1 && segs[end - 1] === '') end-- // superset: any trailing slashes
  let level = [ix.root]
  for (let i = 1; i < end && level.length; i++) level = step(level, ix.sensitive ? segs[i] : segs[i].toLowerCase())
  const out = new Set()
  for (const n of level) for (const layer of n.ends) out.add(layer)
  return out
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
  layer.match = fastMatch
}

function fastMatch(path) {
  const ix = this[kIx]
  if (path !== ix.lastPath) {
    ix.lastSet = candidates(ix, path)
    ix.lastPath = path
  }
  const set = ix.lastSet
  return set === null || set.has(this) ? Object.getPrototypeOf(this).match.call(this, path) : false
}

const isRouter = (fn) => typeof fn === 'function' && Array.isArray(fn.stack) && typeof fn.handle === 'function'

function index(router, seen) {
  if (seen.has(router)) return
  seen.add(router)
  router[kSeen] = router.stack.length
  const ix = { root: node(), sensitive: Boolean(router.caseSensitive), lastPath: undefined, lastSet: null }
  const simple = []
  for (const layer of router.stack) {
    if (!layer.route) {
      if (isRouter(layer.handle)) index(layer.handle, seen)
      continue
    }
    const segs = patternSegments(layer.rawPath, ix.sensitive)
    if (segs) simple.push([layer, segs])
  }
  if (simple.length >= MIN_ROUTES) for (const [layer, segs] of simple) insert(ix, layer, segs)
}

// Called per request: re-index only when the app's top-level stack changed length.
function prematch(app) {
  const router = app.router
  if (router[kSeen] !== router.stack.length) index(router, new Set())
}

module.exports = { prematch }
