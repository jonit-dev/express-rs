// One workload app. argv: <workload>. Env: PORT, TARGET (express | express-rs | fulmine), EXPRESS_RS_DIR
// (a snapshot of lib/ + the .node, set by bench/workloads.sh), CLUSTER (fulmine only), WORKERS (express-rs only:
// app.listen(port, host, { workers }), RX-28; only the equal-core rows set it), LANE (uv | tokio forces
// that lane; unset or auto lets lib/lane.js pickLane choose).
// The import picks the package; every route parses its input and builds a fresh body per request.
// express-rs uses its native cors/compression/json/static/helmet where they exist, express and fulmine the npm
// (or their own) middleware, so each target is measured with the best honest stack it has. `express.helmet()` sets the
// same headers the `helmet` package sets (probed once at listen), so realistic-stack still sends 13 security headers.
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const target = process.env.TARGET ?? 'express-rs'
const rsDir = process.env.EXPRESS_RS_DIR ?? fileURLToPath(new URL('..', import.meta.url))
const express = require({ express: 'express', fulmine: 'fulmine.js', 'express-rs': `${rsDir}/lib/express.js` }[target])
const native = target !== 'express' // express-rs and fulmine ship these themselves
const cors = target === 'express-rs' ? express.cors : require('cors')
const helmet = target === 'express-rs' ? express.helmet : require('helmet')
const compression = native ? express.compression : require('compression')
const clusterSize = process.env.CLUSTER ? Number(process.env.CLUSTER) : undefined
const workers = target === 'express-rs' && process.env.WORKERS ? Number(process.env.WORKERS) : undefined

const app = target === 'fulmine' && clusterSize ? express({ cluster: clusterSize }) : express()
if (target === 'express-rs' && (process.env.LANE === 'uv' || process.env.LANE === 'tokio')) {
  app[Symbol.for('express-rs.lane')] = process.env.LANE
}
const workload = process.argv[2]
const publicDir = fileURLToPath(new URL('./public', import.meta.url))
let hits = 0 // makes every body differ per request, so no target can precompile or cache a response

const items = Array.from({ length: 40 }, (_, i) => ({ id: i, name: `item-${i}`, price: i * 3.5, tags: ['a', 'b'] }))
const data = items // realistic-stack shadows items
const deepFreeze = (v) => {
  if (v !== null && typeof v === 'object') for (const k of Object.keys(v)) deepFreeze(v[k])
  return Object.freeze(v)
}

// Hand-written schema check for json-post: { user: { id: integer, name: non-empty string }, items: number[1..100] }.
function invalid(b) {
  if (!b || typeof b !== 'object') return 'body must be an object'
  if (!Number.isInteger(b.user?.id)) return 'user.id must be an integer'
  if (typeof b.user.name !== 'string' || b.user.name === '') return 'user.name must be a non-empty string'
  if (!Array.isArray(b.items) || b.items.length < 1 || b.items.length > 100) return 'items must hold 1 to 100 numbers'
  if (!b.items.every((x) => typeof x === 'number')) return 'items must be numbers'
  return null
}

function dynamic() {
  app.use(compression())
  app.get('/dyn/:id', (req, res) => {
    const n = ++hits
    const rows = Array.from({ length: 300 }, (_, i) => ({
      id: i,
      name: `row-${req.params.id}-${n}-${i}`,
      score: (i * 7 + n) % 1000,
      tags: ['alpha', 'beta', `t${(i + n) % 17}`],
    }))
    res.json({ id: req.params.id, n, rows })
  })
}

const routes = {
  // GET /users/:id?q=x
  hello() {
    app.get('/users/:id', (req, res) => res.json({ id: req.params.id, q: req.query.q, n: ++hits }))
  },
  // Closure-free twin of hello: no captured state, so express-rs route lowering can apply. The per-request value is
  // Math.random() (unique per request; Date.now() repeats within 1 ms at 300k RPS).
  'hello-pure'() {
    app.get('/users/:id', (req, res) => res.json({ id: req.params.id, q: req.query.q, n: Math.random() }))
  },
  // 1,000 closure-free routes: each handler is built from source text, so its route number is a literal, not a capture.
  'routes-pure'() {
    for (let i = 0; i < 1000; i++) {
      app.get(
        `/r${i}/:id`,
        new Function(`return (req, res) => res.json({ route: ${i}, id: req.params.id, n: Math.random() })`)(),
      )
    }
  },
  // 1,000 routes, a param in each; the suite requests a late one.
  'routes-1000'() {
    for (let i = 0; i < 1000; i++) {
      app.get(`/r${i}/:id`, (req, res) => res.json({ route: i, id: req.params.id, n: ++hits }))
    }
  },
  // helmet, cors, cookie-parser, express.json(), morgan (to a sink), as in fulmine's own table.
  'realistic-stack'() {
    app.use(helmet())
    app.use(cors())
    const mode = target === 'express-rs' ? process.env.STACK_ADAPTERS : undefined
    const both = mode === 'both' || mode === 'snapshot'
    const cookies = both || mode === 'cookies' ? express.cookieParser : require('cookie-parser')
    const logger = both || mode === 'logging' ? express.accessLog : require('morgan')
    // stack-snapshot: the opt-in rows plus a deep-frozen copy of the item data (plain Object.freeze).
    // express-rs finds it and Rust serializes it again for every reply.
    const items = mode === 'snapshot' ? deepFreeze(structuredClone(data)) : data
    app.use(cookies())
    app.use(express.json())
    app.use(logger('combined', { stream: { write() {} } }))
    app.get('/api/items/:id', (req, res) => res.json({ id: req.params.id, sid: req.cookies.sid, n: ++hits, items }))
  },
  // static file; the client's accept-encoding picks br or gzip.
  'static-br'() {
    app.use(compression())
    app.use(express.static(publicDir))
  },
  // POST + schema check -> 400 on invalid, cors(); the reply carries the parsed input and a fresh id.
  'json-post'() {
    app.use(cors())
    app.use(express.json())
    app.post('/orders', (req, res) => {
      const error = invalid(req.body)
      if (error) return res.status(400).json({ error })
      const { user, items } = req.body
      res.status(201).json({ id: ++hits, user: user.name, total: items.reduce((a, b) => a + b, 0) })
    })
  },
  // RX-25 AC-4: an auth header and two JSON fields -> 401/400 or a shaped 200 with a fresh timestamp. Closure-free,
  // so express-rs route lowering can answer it without V8.
  'validate-shape'() {
    app.use(express.json())
    app.post('/validate', (req, res) => {
      if (req.get('authorization') !== 'Bearer bench') return res.status(401).json({ error: 'unauthorized' })
      const name = req.body.name
      const qty = req.body.qty
      if (name === undefined) return res.status(400).json({ error: 'name is required' })
      if (qty === undefined) return res.status(400).json({ error: 'qty must be 1 to 100' })
      if (qty < 1) return res.status(400).json({ error: 'qty must be 1 to 100' })
      if (qty > 100) return res.status(400).json({ error: 'qty must be 1 to 100' })
      return res.json({ ok: true, name: `item-${name}`, qty: qty, at: Date.now() })
    })
  },
  // RX-30 AC-5: the same POST route with Ajv in front (a snapshot without `express.validate`) and with the native
  // validator. The handler is closure-free, so on the native path the whole route (check and reply) runs in Rust;
  // with Ajv in front the route stays in V8, which is what a user deploys today.
  'json-post-validate'() {
    app.use(express.json())
    const body = {
      type: 'object',
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 64 },
        qty: { type: 'integer', minimum: 1, maximum: 100 },
        tags: { type: 'array', items: { type: 'string' }, maxItems: 4 },
      },
      required: ['name', 'qty'],
      additionalProperties: false,
    }
    let validate
    if (express.validate) {
      validate = express.validate({ body })
    } else {
      const check = new (require('ajv/dist/2020'))({ strictTypes: false }).compile(body)
      validate = (req, res, next) => (check(req.body) ? next() : res.status(400).json({ errors: check.errors }))
    }
    app.post('/orders-v', validate, (req, res) =>
      res.status(201).json({ ok: true, name: req.body.name, qty: req.body.qty, at: Date.now() }),
    )
  },
  // Legacy RX-03 names, kept for the performance-loop profile recipe.
  static() {
    app.use(express.static(publicDir))
  },
  json() {
    app.use(express.json())
    app.post('/echo', (req, res) => res.json(req.body))
  },
  // Dynamic compression (fair-row): a fresh ~22 KB JSON body per request (300 rows keyed by :id and the hit counter),
  // so nothing can be cached or precomputed; the client's accept-encoding picks gzip (dynamic-gzip) or br (dynamic-br).
  'dynamic-gzip': dynamic,
  'dynamic-br': dynamic,
  // CORS + compression + JSON (RX-23 AC-3).
  api() {
    app.use(cors())
    app.use(compression())
    app.get('/api/items/:id', (req, res) => res.json({ id: req.params.id, items }))
  },
}

if (!routes[workload]) throw new Error(`unknown workload ${workload}`)
routes[workload]()
// With workers, every worker thread re-runs this file (routes included) and listens too; each prints ready.
app.listen(Number(process.env.PORT), '127.0.0.1', ...(workers ? [{ workers }] : []), () => console.log('ready'))
