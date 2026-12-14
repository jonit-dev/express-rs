// RX-25 AC-1: a lowered route answers exactly like Express (status, headers, body) for many inputs, and a happy
// request never reaches JS. Every case runs on real express@5 too (TARGET=express makes both sides the same).
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import http from 'node:http'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { express, isExpress, start } from '../integration/_target.mjs'

const require = createRequire(import.meta.url)
const real = require('express')
const native = isExpress ? undefined : require('../../index.js')
const jsCalls = () => (native ? native.jsDispatchCount() : 0)

// [name, source of the reply expression, lowered?]. Each runs as `(req, res) => <reply>` on GET /<name>/:id.
const shapes = [
  ['params', 'res.json({ id: req.params.id })', true],
  ['query', 'res.json({ id: req.params.id, q: req.query.q })', true],
  ['qempty', "res.json({ k: req.query[''], q: req.query.q })", true],
  ['qbracket', "res.json({ q: req.query['q'], i: req.params['id'] })", true],
  ['date', 'res.json({ id: req.params.id, n: Date.now() })', true],
  ['random', 'res.json({ id: req.params.id, n: Math.random(), m: Math.random() })', true],
  ['array', 'res.json([1, 2.5, -3, 1e3, 0.1, 1e20, null, true, false])', true],
  ['nested', 'res.json({ a: { b: [{ c: req.params.id }] } })', true],
  ['status201', 'res.status(201).json({ ok: true })', true],
  ['status404', "res.status(404).json({ error: 'nope', id: req.params.id })", true],
  ['status500', "res.status(500).send('boom ' + req.params.id)", true],
  ['status418', "res.status(418).send('tea')", true],
  ['send', "res.send('hello ' + req.params.id)", true],
  ['sendhtml', "res.send('<b>' + req.params.id + '</b>')", true],
  ['sendempty', "res.send('')", true],
  ['plusnum', 'res.json({ a: 1 + 2, b: 0.1 + 0.2, c: 1.5 + 1.5 })', true],
  ['plusmixed', "res.json({ a: 1 + 'x', b: 'x' + 1, c: req.query.q + 1, d: 1 + req.query.q })", true],
  ['plusbool', "res.json({ a: 'x' + true, b: 'x' + null, c: 'x' + undefined })", true],
  ['unicode', "res.json({ s: 'é😀\\n\"\\\\', t: '\\u0001\\u007f' })", true],
  ['keys', "res.json({ 'a-b': 1, 'c d': 2, e: undefined, f: [undefined] })", true],
  ['nullish', 'res.json({ a: null, b: undefined })', true],
  ['negzero', 'res.json({ a: -0, b: 0, c: -1.5 })', true],
  ['scalar', "res.json('just a string')", true],
  ['number', 'res.json(42)', true],
  ['nulljson', 'res.json(null)', true],
  ['bigint', 'res.json({ x: 1e21 })', false],
  ['intkey', "res.json({ 1: 'x', b: 2 })", false],
  ['nostatus', 'res.status(204).json({})', false],
  ['status304', 'res.status(304).send("x")', false],
  ['sendnum', 'res.send(42)', false],
  ['sendobj', "res.send({ a: 'b' })", false],
  ['math', 'res.json({ r: Math.max(1, 2) })', false],
  ['header', "res.json({ h: req.headers['x-a'] })", true], // RX-25 Phase 2: headers now lower
  ['spread', 'res.json({ ...req.query })', false],
  ['cookie', "res.cookie('a', 'b').json({})", false],
  ['setheader', "res.set('x-a', 'b').json({})", true], // RX-25 Phase 2: reply headers ride the Program
  ['setstatus', "res.set('x-a', 'b').status(201).json({ ok: true })", true],
  ['setbanned', "res.set('Content-Type', 'text/plain').json({})", false],
  ['setdup', "res.set('x-a', '1').set('x-a', '2').json({})", true], // last call wins, as in Express
  // RX-25 Phase 2: res.type resolves at compile time; send/json then force charset=utf-8, as Express does.
  ['typehtml', "res.type('html').json({})", true],
  ['typefull', "res.type('Application/XML').send('<a/>')", true],
  ['typelast', "res.status(201).type('txt').set('x-a', 'b').type('css').send('x')", true],
  ['typeunknown', "res.type('foo').send('x')", false],
  ['typeparams', "res.type('text/plain; charset=latin1').send('x')", false],
  ['refold', "res.json({ f: req.get('referrer'), r: req.headers.referrer })", true],
  ['badparam', 'res.json({ x: req.params.other })', false],
  ['jsonp', 'res.jsonp({ a: 1 })', false],
]
const handlers = shapes
// A few real function forms, closure-free (lowered) and not.
const forms = {
  template: [(req, res) => res.send(`${req.params.id}/${req.query.q}`), true],
  fnexpr: [(req, res) => res.json({ id: req.params.id }), true],
  fnnamed: [
    function named(a, b) {
      b.send(`x${a.params.id}`)
    },
    true,
  ],
  arrowblock: [
    (req, res) => {
      const id = req.params.id
      const q = req.query.q
      return res.json({ id, q, both: `${id}${q}` })
    },
    true,
  ],
  arrowstatus: [(req, res) => res.status(202).json([req.params.id]), true],
  strict: [(req, res) => res.json({ id: req.params.id }), true],
  noreturn: [
    (req, res) => {
      res.json({ id: req.params.id })
    },
    true,
  ],
  async: [async (req, res) => res.json({ id: req.params.id }), false],
  three: [(req, res, next) => res.json({ id: req.params.id }), false],
  thisuse: [
    function (req, res) {
      return res.json({ id: this.x })
    },
    false,
  ],
  twostmt: [
    (req, res) => {
      res.set('a', 'b')
      res.json({})
    },
    false,
  ],
  letdecl: [
    (req, res) => {
      let a = req.params.id
      a += '!'
      return res.json({ a })
    },
    false,
  ],
  cond: [(req, res) => (req.query.q ? res.json({ a: 1 }) : res.json({ a: 2 })), false],
  // RX-25 Phase 2: if/else over comparisons, and every path replying with the same status and kind.
  ifelse: [
    (req, res) => {
      if (req.params.id === '7') {
        return res.json({ seven: true })
      } else {
        return res.json({ seven: false })
      }
    },
    true,
  ],
  ifnoelse: [
    (req, res) => {
      const id = req.params.id
      if (id !== '7') return res.json({ other: id })
      return res.json({ seven: true })
    },
    true,
  ],
  ifnum: [
    (req, res) => {
      if (Date.now() > 0) return res.json({ low: true })
      return res.json({ low: false })
    },
    true,
  ],
  ifsend: [
    (req, res) => {
      if (`${req.params.id}` === '7') return res.send('seven')
      return res.send(`other ${req.params.id}`)
    },
    true,
  ],
  // RX-25 Phase 2: request headers, read lazily and case-insensitively like Node's lowercased map.
  header: [(req, res) => res.json({ c: req.get('Connection'), m: req.get('x-absent') }), true],
  headerdot: [(req, res) => res.json({ c: req.headers.connection, m: req.headers['x-absent'] }), true],
  setcookie: [(req, res) => res.json({ c: req.get('set-cookie') }), false],
  // RX-25 Phase 3: each path ends with its own reply shape. Express sends a res.set header only on its own branch.
  ifheader: [
    (req, res) => {
      if (req.params.id === '7') return res.set('x-a', 'b').json({ seven: true })
      return res.json({ seven: false })
    },
    true,
  ],
  iftype: [
    (req, res) => {
      if (req.params.id === '7') return res.type('txt').send('seven')
      return res.send('other')
    },
    true,
  ],
  ifstatus: [
    (req, res) => {
      if (req.params.id === '7') return res.status(404).json({ found: false })
      return res.json({ found: true })
    },
    true,
  ],
}
let counter = 0
const closure = (req, res) => res.json({ id: req.params.id, n: ++counter })

function build(app) {
  for (const [name, src] of handlers) {
    // eslint-disable-next-line no-new-func
    app.get(`/${name}/:id`, new Function('req', 'res', `return ${src}`))
  }
  for (const [name, [fn]] of Object.entries(forms)) app.get(`/f-${name}/:id`, fn)
  app.get('/closure/:id', closure)
  app.get(
    '/multi/:id',
    (req, res, next) => next(),
    (req, res) => res.json({ a: 1 }),
  )
  app.post('/posted/:id', (req, res) => res.json({ id: req.params.id }))
  app.get('/root', (req, res) => res.json({ root: true }))
  app.get('/', (req, res) => res.send('index'))
}

const lowered = new Set([
  ...shapes.filter((s) => s[2]).map((s) => s[0]),
  ...Object.entries(forms)
    .filter(([, f]) => f[1])
    .map(([n]) => `f-${n}`),
  'posted',
  'root',
])
const ids = [
  '7', // the branch every if/else shape takes: `=== '7'`
  '42',
  'a%20b',
  '%C3%A9',
  '%F0%9F%98%80',
  'x%2Fy',
  'A.b-c_d~e',
  '%22q%22',
  '%5C',
  '%00',
  '%0A',
  '%3Cb%3E',
  '%E4%BD%A0',
  'a'.repeat(300),
  "a'b",
  'a:b',
  'a@b.c',
  '1,2',
  'a;b',
  'a+b',
  'a=b',
  'a&b',
  'a!b$',
  '(x)',
  '*',
  '%2e%2e',
]
const queries = [
  '',
  '?q=x',
  '?q=',
  '?q',
  '?q=a+b%21',
  '?q=%C3%A9',
  '?z=1&q=2',
  '?q=1&q=2',
  '?%71=k',
  '?q=%zz',
  '?q=%E0%A4%A',
  '?q[a]=1',
  '?q=a%26b',
  '?x=1&&q=3',
  '?=x&q=y',
  '?q=1#frag',
]

function call(base, method, path, headers = {}) {
  const { hostname, port } = new URL(base)
  return new Promise((resolve, reject) => {
    const req = http.request(
      // A server that never answers must fail here, not stall the suite.
      {
        hostname,
        port,
        method,
        path,
        agent: false,
        timeout: 5000,
        headers: { connection: 'close', ...headers },
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () =>
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }),
        )
      },
    )
    req.on('timeout', () => req.destroy(new Error(`no answer: ${method} ${path} (${base})`)))
    req.on('error', reject)
    req.end()
  })
}

// Express and express-rs differ in these on purpose or by clock.
const IGNORED = new Set(['date', 'connection', 'keep-alive'])
function normal(r, route) {
  const headers = Object.fromEntries(Object.entries(r.headers).filter(([k]) => !IGNORED.has(k)))
  let body = r.body
  if (route === 'random') {
    // Two random doubles per reply: the values, the length and the ETag over them differ between two servers.
    body = body.replace(/"n":[0-9.e-]+,"m":[0-9.e-]+/, '"n":R,"m":R')
    delete headers.etag
    delete headers['content-length']
  }
  if (route === 'date') {
    // A millisecond clock: the value and the ETag over it differ between two servers.
    body = body.replace(/\d{13}/, 'NOW')
    delete headers.etag
  }
  if (route === 'closure') {
    body = body.replace(/"n":\d+/, '"n":N') // one counter, two servers
    delete headers.etag
    delete headers['content-length']
  }
  if (route.startsWith('status500') || route.includes('404') || /^<!DOCTYPE/.test(body))
    body = body.replace(/<pre>[\s\S]*<\/pre>/, '<pre>…</pre>')
  return { status: r.status, headers, body }
}

async function servers(setup) {
  const a = isExpress ? real() : express()
  const b = real()
  setup(a)
  setup(b)
  const [rs, ex] = await Promise.all([start(a), start(b)])
  return { rs, ex, close: () => Promise.all([rs.close(), ex.close()]) }
}

// One route x every id x every query: same reply as Express; lowered routes skip JS on happy inputs.
// Request headers a route needs to see; both servers get the same ones.
const reqHeaders = {
  // The `header` shape reads req.headers['x-a']; the f-header/f-headerdot forms read x-absent.
  header: { 'x-a': 'w1' },
  'f-header': { 'x-absent': 'seen' },
  'f-headerdot': { 'x-absent': 'seen' },
  refold: { referer: 'http://r/' },
}

async function checkRoute(s, route, counts) {
  const extra = reqHeaders[route] ?? {}
  for (const id of ids) {
    for (const q of queries) {
      const path = `/${route}/${id}${q}`
      const before = jsCalls()
      const got = await call(s.rs.base, 'GET', path, extra)
      const viaJs = jsCalls() - before
      const want = await call(s.ex.base, 'GET', path, extra)
      assert.deepEqual(normal(got, route), normal(want, route), path)
      counts.checked++
      if (isExpress) continue
      // Happy inputs: no repeated key and no bad escape.
      const happy = !/%zz|%E0%A4%A|q=1&q=2/.test(path)
      if (lowered.has(route) && happy) assert.equal(viaJs, 0, `${path} reached JS`)
      if (!lowered.has(route)) assert.equal(viaJs, 1, `${path} should stay in V8`)
    }
  }
}

test('AC-1: every shape answers like Express for 25 ids x 23 queries; lowered happy requests make 0 JS calls', async () => {
  const s = await servers(build)
  const counts = { checked: 0 }
  try {
    for (const route of [...handlers.map(([n]) => n), ...Object.keys(forms).map((n) => `f-${n}`), 'closure'])
      await checkRoute(s, route, counts)
  } finally {
    await s.close()
  }
  assert.ok(counts.checked > 10_000)
})

test('AC-1: paths, methods and conditional requests match Express', async () => {
  const s = await servers(build)
  try {
    const first = await call(s.rs.base, 'GET', '/params/7')
    const probes = [
      ['GET', '/params/7/'],
      ['GET', '/PARAMS/7'],
      ['GET', '/params/7//'],
      ['GET', '//params/7'],
      ['GET', '/params//7'],
      ['GET', '/params'],
      ['GET', '/params/'],
      ['GET', '/params/7/extra'],
      ['GET', '/root'],
      ['GET', '/root/'],
      ['GET', '/'],
      ['HEAD', '/params/7'],
      ['OPTIONS', '/params/7'],
      ['POST', '/params/7'],
      ['POST', '/posted/9'],
      ['PUT', '/posted/9'],
      ['GET', '/posted/9'],
      ['GET', '/params/7', { 'if-none-match': first.headers.etag }],
      ['GET', '/params/7', { 'if-none-match': '"other"' }],
      ['GET', '/params/7', { 'if-modified-since': new Date(Date.now() + 86_400_000).toUTCString() }],
      ['GET', '/params/7', { 'cache-control': 'no-cache' }],
      ['GET', '/params/7', { accept: 'text/html', 'accept-encoding': 'gzip', 'x-anything': 'y' }],
      ['GET', '/params/7', { 'content-length': '0' }],
      ['GET', '/multi/1'],
      ['GET', '/nothing/here'],
    ]
    for (const [method, path, headers] of probes) {
      const got = normal(await call(s.rs.base, method, path, headers), 'p')
      const want = normal(await call(s.ex.base, method, path, headers), 'p')
      assert.deepEqual(got, want, `${method} ${path} ${JSON.stringify(headers)}`)
    }
  } finally {
    await s.close()
  }
})

test('AC-1: a lowered reply is built per request (fresh body, fresh ETag)', { skip: isExpress }, async () => {
  const s = await servers((app) =>
    app.get('/t/:id', (req, res) => res.json({ id: req.params.id, q: req.query.q, n: Date.now() })),
  )
  try {
    const before = native.loweredCount()
    const a = await call(s.rs.base, 'GET', '/t/1?q=a')
    const b = await call(s.rs.base, 'GET', '/t/2?q=b')
    assert.equal(native.loweredCount() - before, 2)
    assert.deepEqual([JSON.parse(a.body).id, JSON.parse(b.body).id], ['1', '2'])
    assert.deepEqual([JSON.parse(a.body).q, JSON.parse(b.body).q], ['a', 'b'])
    assert.notEqual(a.headers.etag, b.headers.etag)
    assert.ok(Math.abs(JSON.parse(a.body).n - Date.now()) < 5000)
  } finally {
    await s.close()
  }
})

test('AC-1: Math.random() in a lowered route is a fresh double in [0, 1) per request', {
  skip: isExpress,
}, async () => {
  const s = await servers((app) => app.get('/r/:id', (req, res) => res.json({ id: req.params.id, n: Math.random() })))
  try {
    const before = native.loweredCount()
    const seen = new Set()
    for (let i = 0; i < 200; i++) {
      const n = JSON.parse((await call(s.rs.base, 'GET', `/r/${i}`)).body).n
      assert.ok(n >= 0 && n < 1, `${n}`)
      seen.add(n)
    }
    assert.equal(native.loweredCount() - before, 200)
    assert.equal(seen.size, 200)
  } finally {
    await s.close()
  }
})

test('AC-1: a mocked Math.random or Date.now keeps the route in V8', { skip: isExpress }, async () => {
  const real = Math.random
  const cases = [
    () => Math.random.bind(null), // bound: still prints "[native code]"
    () => new Proxy(real, {}), // what node:test mock.method installs
  ]
  for (const make of cases) {
    Math.random = make()
    try {
      const s = await servers((app) => app.get('/r/:id', (req, res) => res.json({ n: Math.random() })))
      try {
        const before = native.loweredCount()
        await call(s.rs.base, 'GET', '/r/1')
        assert.equal(native.loweredCount(), before)
      } finally {
        await s.close()
      }
    } finally {
      Math.random = real
    }
  }
  Object.defineProperty(Math, 'random', { get: () => real, configurable: true })
  try {
    const s = await servers((app) => app.get('/r/:id', (req, res) => res.json({ n: Math.random() })))
    const before = native.loweredCount()
    await call(s.rs.base, 'GET', '/r/1')
    assert.equal(native.loweredCount(), before)
    await s.close()
  } finally {
    Object.defineProperty(Math, 'random', { value: real, writable: true, configurable: true })
  }
})

// Each setup must keep its routes in V8 (or change the reply): the output still equals Express.
const apps = {
  'middleware before the route': (app) => {
    app.use((req, res, next) => {
      res.set('x-mw', '1')
      next()
    })
    app.get('/p/:id', (req, res) => res.json({ id: req.params.id }))
  },
  'json spaces': (app) => {
    app.set('json spaces', 2)
    app.get('/p/:id', (req, res) => res.json({ id: req.params.id }))
  },
  'json escape': (app) => {
    app.set('json escape', true)
    app.get('/p/:id', (req, res) => res.json({ id: req.params.id }))
  },
  'json replacer': (app) => {
    app.set('json replacer', (k, v) => (k === 'id' ? 'R' : v))
    app.get('/p/:id', (req, res) => res.json({ id: req.params.id }))
  },
  'etag off': (app) => {
    app.set('etag', false)
    app.get('/p/:id', (req, res) => res.json({ id: req.params.id }))
  },
  'etag strong': (app) => {
    app.set('etag', 'strong')
    app.get('/p/:id', (req, res) => res.json({ id: req.params.id }))
  },
  'etag custom': (app) => {
    app.set('etag', () => '"custom"')
    app.get('/p/:id', (req, res) => res.json({ id: req.params.id }))
  },
  'x-powered-by off': (app) => {
    app.disable('x-powered-by')
    app.get('/p/:id', (req, res) => res.json({ id: req.params.id }))
  },
  'strict routing': (app) => {
    app.enable('strict routing')
    app.get('/p/:id', (req, res) => res.json({ id: req.params.id }))
  },
  'case sensitive routing': (app) => {
    app.enable('case sensitive routing')
    app.get('/p/:id', (req, res) => res.json({ id: req.params.id }))
  },
  'query parser extended': (app) => {
    app.set('query parser', 'extended')
    app.get('/p/:id', (req, res) => res.json({ id: req.params.id, q: req.query.q }))
  },
  'query parser off': (app) => {
    app.set('query parser', false)
    app.get('/p/:id', (req, res) => res.json({ id: req.params.id, q: req.query.q }))
  },
  'app.param callback': (app) => {
    app.param('id', (req, res, next, id) => {
      res.set('x-param', id)
      next()
    })
    app.get('/p/:id', (req, res) => res.json({ id: req.params.id }))
  },
  'res.json patched': (app) => {
    app.response.json = function (o) {
      return this.send(`patched ${JSON.stringify(o)}`)
    }
    app.get('/p/:id', (req, res) => res.json({ id: req.params.id }))
  },
  'res.setHeader patched': (app) => {
    app.response.setHeader = function (k, v) {
      return Object.getPrototypeOf(app.response).setHeader.call(this, k, k === 'ETag' ? '"patched"' : v)
    }
    app.get('/p/:id', (req, res) => res.json({ id: req.params.id }))
  },
  'res.end patched': (app) => {
    app.response.end = function (chunk, enc) {
      this.setHeader('x-end', 'patched')
      return Object.getPrototypeOf(app.response).end.call(this, chunk, enc)
    }
    app.get('/p/:id', (req, res) => res.send(req.params.id))
    // The libuv lane answers an unmatched path natively without calling res.end (pre-existing on main), so keep the probe in JS.
    app.use((req, res) => res.status(404).send('nf'))
  },
  'res.status patched': (app) => {
    app.response.status = function () {
      return this.set('x-st', '1')
    }
    app.get('/p/:id', (req, res) => res.status(201).json({ id: req.params.id }))
  },
  'req.query patched': (app) => {
    Object.defineProperty(app.request, 'query', { get: () => ({ q: 'patched' }) })
    app.get('/p/:id', (req, res) => res.json({ id: req.params.id, q: req.query.q }))
  },
  'earlier overlapping route': (app) => {
    app.get('/p/:id', (req, res, next) => (req.params.id === '1' ? res.send('first') : next()))
    app.get('/p/:id', (req, res) => res.json({ id: req.params.id }))
  },
  'earlier route all': (app) => {
    app.all('/p/:id', (req, res, next) => next())
    app.get('/p/:id', (req, res) => res.json({ id: req.params.id }))
  },
  'earlier regexp route': (app) => {
    app.get(/^\/p\/1$/, (req, res) => res.send('regexp'))
    app.get('/p/:id', (req, res) => res.json({ id: req.params.id }))
  },
  'earlier splat route': (app) => {
    app.get('/p/*rest', (req, res, next) => next())
    app.get('/p/:id', (req, res) => res.json({ id: req.params.id }))
  },
  'mounted router': (app) => {
    const r = express.Router ? express.Router() : real.Router()
    r.get('/x', (req, res) => res.send('router'))
    app.use('/p', r)
    app.get('/p/:id', (req, res) => res.json({ id: req.params.id }))
  },
  'disjoint earlier route': (app) => {
    app.get('/other/:id', (req, res) => res.send('other'))
    app.get('/p/:id', (req, res) => res.json({ id: req.params.id }))
  },
}
for (const [name, setup] of Object.entries(apps)) {
  test(`AC-1: ${name} matches Express`, async () => {
    const s = await servers(setup)
    try {
      for (const path of ['/p/1', '/p/2?q=a', '/P/3/', '/p/4?q=a&q=b', '/p/x%20y', '/other/5', '/p/x']) {
        for (const method of ['GET', 'HEAD', 'OPTIONS']) {
          const got = normal(await call(s.rs.base, method, path), 'p')
          const want = normal(await call(s.ex.base, method, path), 'p')
          assert.deepEqual(got, want, `${name}: ${method} ${path}`)
        }
      }
    } finally {
      await s.close()
    }
  })
}

test('AC-1: settings that stay lowerable still lower; a late app.set stops lowering', { skip: isExpress }, async () => {
  const mk = () => express()
  const app = mk()
  app.get('/p/:id', (req, res) => res.json({ id: req.params.id }))
  const s = await start(app)
  try {
    const n0 = native.loweredCount()
    await call(s.base, 'GET', '/p/1')
    assert.equal(native.loweredCount() - n0, 1)
    app.set('json spaces', 2) // after listen(): Rust holds a copy of the settings, so it must stop
    const j0 = jsCalls()
    const r = await call(s.base, 'GET', '/p/1')
    assert.equal(jsCalls() - j0, 1)
    assert.equal(r.body, '{\n  "id": "1"\n}')
  } finally {
    await s.close()
  }
})

// A fake that is already installed when listen() runs must keep the route in V8, and the reply must match Express.
async function fakedBeforeListen(owner, name, fake, reply) {
  const handler = new Function(`return (req, res) => res.json(${reply})`)() // closure-free source, so it would lower
  const real = owner[name]
  owner[name] = fake
  try {
    const s = await servers((app) => app.get('/g/:id', handler))
    try {
      const before = native.loweredCount()
      const got = normal(await call(s.rs.base, 'GET', '/g/1'), 'g')
      const want = normal(await call(s.ex.base, 'GET', '/g/1'), 'g')
      assert.deepEqual(got, want)
      assert.equal(native.loweredCount(), before)
    } finally {
      await s.close()
    }
  } finally {
    owner[name] = real
  }
}

test('AC-1: a fake Date.now installed before listen() keeps the route in V8', { skip: isExpress }, async () => {
  // A plain function prints its own source, not "[native code]": the identity check alone would not see this at load.
  await fakedBeforeListen(Date, 'now', () => 1234, '{ n: Date.now() }')
})

test('AC-1: a fake Math.random installed before listen() keeps the route in V8', { skip: isExpress }, async () => {
  await fakedBeforeListen(Math, 'random', () => 0.5, '{ n: Math.random() }')
})

test('AC-1: a fake installed before express-rs loads (test-runner preload) keeps the route in V8', {
  skip: isExpress,
}, () => {
  const script = `
    Date.now = () => 1234
    const express = require(${JSON.stringify(require.resolve('../..'))})
    const native = require(${JSON.stringify(require.resolve('../../index.js'))})
    const app = express()
    app.get('/g/:id', (req, res) => res.json({ n: Date.now() }))
    const s = app.listen(0, async () => {
      const r = await fetch('http://127.0.0.1:' + s.address().port + '/g/1')
      console.log(JSON.stringify([await r.text(), native.loweredCount()]))
      s.close()
    })`
  const out = execFileSync(process.execPath, ['-e', script], { encoding: 'utf8' })
  assert.deepEqual(JSON.parse(out), ['{"n":1234}', 0])
})

test('AC-1: a patched JSON.stringify keeps the route in V8', { skip: isExpress }, async () => {
  const real = JSON.stringify
  const sorted = (v, r, sp) =>
    real(
      v,
      r ??
        ((k, x) =>
          x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort()) : x),
      sp,
    )
  await fakedBeforeListen(JSON, 'stringify', sorted, '{ b: 1, a: 2 }')
})

test('AC-1: a native-looking bound JSON.stringify keeps the route in V8', { skip: isExpress }, async () => {
  await fakedBeforeListen(JSON, 'stringify', JSON.stringify.bind(JSON), '{ a: 1 }')
})

test('AC-1: a replaced global JSON object keeps the route in V8', { skip: isExpress }, async () => {
  const realJSON = globalThis.JSON
  globalThis.JSON = Object.create(realJSON)
  try {
    const s = await servers((app) => app.get('/g/:id', (req, res) => res.json({ id: req.params.id })))
    try {
      const before = native.loweredCount()
      await call(s.rs.base, 'GET', '/g/1')
      assert.equal(native.loweredCount(), before)
    } finally {
      await s.close()
    }
  } finally {
    globalThis.JSON = realJSON
  }
})

test("AC-1: a 'request' listener (socket.io pattern) turns lowering off", { skip: isExpress }, async () => {
  const app = express()
  app.get('/:id', (req, res) => res.json({ id: req.params.id }))
  const s = await start(app)
  try {
    const before = native.loweredCount()
    const seen = []
    s.server.on('request', (req) => seen.push(req.url))
    const r = await call(s.base, 'GET', '/socket.io/?EIO=4')
    assert.equal(native.loweredCount(), before)
    assert.deepEqual(seen, ['/socket.io/?EIO=4'])
    assert.equal(r.status, 200)
  } finally {
    await s.close()
  }
})

test('AC-1 known limit: a Math.random mock installed after listen() is not observed', { skip: isExpress }, async () => {
  const s = await servers((app) => app.get('/g/:id', (req, res) => res.json({ n: Math.random() })))
  const real = Math.random
  try {
    Math.random = () => 0.5
    const before = native.loweredCount()
    const r = await call(s.rs.base, 'GET', '/g/1')
    assert.equal(native.loweredCount() - before, 1) // Rust answered; the fake did not run
    assert.notEqual(JSON.parse(r.body).n, 0.5)
  } finally {
    Math.random = real
    await s.close()
  }
})

// RX-25 review findings (2026-12-13). The JSON-route fast path runs the handler on a `res` stand-in that has only
// status and json, so a res.set or res.type chain must stay off it; Express answers these with 200.
test('a res.set or res.type chain on a closure handler answers like Express', async () => {
  let hits = 0
  const s = await servers((app) => {
    app.get('/t/:id', (req, res) => res.type('html').json({ n: ++hits }))
    app.get('/s/:id', (req, res) => res.set('x-a', 'b').json({ n: ++hits }))
    // Lowering rejects a framing header, and the fast path then sent nothing at all (ROADMAP open framework item).
    app.get('/te/:id', (req, res) => res.set('transfer-encoding', 'chunked').json({ a: 1 }))
  })
  try {
    for (const path of ['/t/1', '/s/1', '/te/1']) {
      const [a, b] = await Promise.all([call(s.rs.base, 'GET', path), call(s.ex.base, 'GET', path)])
      assert.equal(a.status, b.status, path)
      assert.equal(a.headers['content-type'], b.headers['content-type'], path)
      assert.equal(a.headers['x-a'], b.headers['x-a'], path)
      assert.equal(a.headers['transfer-encoding'], b.headers['transfer-encoding'], path)
    }
    const [a, b] = await Promise.all([call(s.rs.base, 'GET', '/te/1'), call(s.ex.base, 'GET', '/te/1')])
    assert.equal(a.body, b.body)
  } finally {
    await s.close()
  }
})

test('an edited mime-types table keeps res.type routes in V8', { skip: isExpress }, async () => {
  const mime = require(require.resolve('mime-types', { paths: [require.resolve('express/lib/response')] }))
  const previous = mime.types.js
  mime.types.js = 'application/javascript'
  try {
    const s = await servers((app) => app.get('/m/:id', (req, res) => res.type('js').send('x')))
    try {
      const before = native.loweredCount()
      const r = await call(s.rs.base, 'GET', '/m/1')
      assert.equal(native.loweredCount(), before)
      assert.equal(r.headers['content-type'], 'application/javascript; charset=utf-8')
    } finally {
      await s.close()
    }
  } finally {
    mime.types.js = previous
  }
})
