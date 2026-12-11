// RX-34: compiled route call. A router with many simple routes runs Express's own `handle` on a short view of its
// stack (the candidate routes for the path plus every other layer, in registration order). These tests pin the
// Express semantics the view must keep. Every test runs on express-rs and on real express@5 (TARGET=express).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { express, isExpress, start } from './_target.mjs'

// A middleware that records its name on the request, and a handler that answers with the record.
const log = (res, name) => {
  res.locals.t ??= []
  res.locals.t.push(name)
}
const t = (name) => (req, res, next) => {
  log(res, name)
  next()
}
const end = (name) => (req, res) => {
  log(res, name)
  res.send(`${res.locals.t.join(',')} ${req.baseUrl}|${req.route?.path}|${JSON.stringify(req.params)}`)
}

// n (at least MIN_VIEW) simple routes that record their index and fall through, so a later layer can answer.
function table(app, n = 130, name = 'r') {
  for (let i = 0; i < n; i++) app.get(`/${name}${i}/:id`, t(`${name}${i}`))
}

// One line per request: "status body" (404 and error pages keep the status only).
async function hit(base, reqs) {
  const out = []
  for (const [method, path] of reqs) {
    const r = await fetch(base + path, { method })
    const body = method === 'HEAD' ? (r.headers.get('content-length') ?? '') : await r.text()
    out.push(r.status === 404 ? '404' : `${r.status} ${body}`)
  }
  return out
}

async function check(app, reqs, expected) {
  const s = await start(app)
  try {
    assert.deepEqual(await hit(s.base, reqs), expected)
  } finally {
    await s.close()
  }
}

test('route-call: params, req.route, HEAD fallback, OPTIONS Allow and 404 match Express', async () => {
  const app = express()
  table(app)
  app.get('/p/:id', end('p'))
  app.post('/p/:id', (req, res) => res.send('post p'))
  await check(
    app,
    [
      ['GET', '/p/abc'],
      ['GET', '/p/%20x'],
      ['HEAD', '/p/q'],
      ['OPTIONS', '/p/1'],
      ['POST', '/p/1'],
      ['DELETE', '/p/1'],
      ['GET', '/r40/1'],
      ['GET', '/r5'],
      ['GET', '/'],
    ],
    [
      '200 p |/p/:id|{"id":"abc"}',
      '200 p |/p/:id|{"id":" x"}',
      '200 20',
      '200 GET, HEAD, POST',
      '200 post p',
      '404',
      '404',
      '404',
      '404',
    ],
  )
})

test('route-call: registration order across use, routes and routers, with next() and next("route")', async () => {
  const app = express()
  app.use(t('mw1'))
  app.get('/x/:id', t('x1'))
  table(app)
  app.use('/x', t('use-x'))
  app.get(
    '/x/:id',
    (req, res, next) => {
      if (req.params.id !== 'skip') return next()
      log(res, 'x2-skip')
      next('route')
    },
    t('x2-second'), // skipped by next('route')
  )
  app.get('/x/:id', t('x3'), end('x3-end'))
  app.get('/x/skip', end('literal'))
  app.get('/x/:id', end('never'))
  await check(
    app,
    [
      ['GET', '/x/a'],
      ['GET', '/x/skip'],
    ],
    [
      '200 mw1,x1,use-x,x2-second,x3,x3-end |/x/:id|{"id":"a"}',
      '200 mw1,x1,use-x,x2-skip,x3,x3-end |/x/:id|{"id":"skip"}',
    ],
  )
})

test('route-call: next("router") leaves the router, next("route") leaves one route', async () => {
  const app = express()
  const api = express.Router()
  table(api)
  api.get('/s/:id', (req, res, next) => next('router'))
  api.get('/s/:id', end('same router, never'))
  app.use('/api', api)
  app.get('/api/s/:id', end('outer'))
  app.get('/api/r3/:id', end('outer r3'))
  await check(
    app,
    [
      ['GET', '/api/s/1'],
      ['GET', '/api/r3/9'],
      ['GET', '/api/r4/9'],
    ],
    ['200 outer |/api/s/:id|{"id":"1"}', '200 r3,outer r3 |/api/r3/:id|{"id":"9"}', '404'],
  )
})

test('route-call: app.param and router.param callbacks run once per request, in order', async () => {
  const app = express()
  app.param('id', (req, res, next, v) => t(`app:${v}`)(req, res, next))
  table(app)
  const api = express.Router()
  api.param('id', (req, res, next, v) => t(`api:${v}`)(req, res, next))
  table(api, 130, 'q')
  api.get('/q5/:id', end('q5'))
  app.use('/m', api)
  app.get('/late/:id', end('late'))
  await check(
    app,
    [
      ['GET', '/m/q5/z'],
      ['GET', '/late/y'],
      ['GET', '/r39/w'],
    ],
    ['200 api:z,q5,q5 /m|/q5/:id|{"id":"z"}', '200 app:y,late |/late/:id|{"id":"y"}', '404'],
  )
})

test('route-call: mounted router, mergeParams, baseUrl and originalUrl', async () => {
  const app = express()
  const child = express.Router({ mergeParams: true })
  table(child)
  child.get('/who', (req, res) => res.send(`${req.baseUrl}|${req.originalUrl}|${JSON.stringify(req.params)}`))
  child.get('/r19/:id', end('r19'))
  const plain = express.Router()
  table(plain)
  plain.get('/r19/:id', end('r19'))
  app.use('/u/:uid', child)
  app.use('/p/:uid', plain)
  await check(
    app,
    [
      ['GET', '/u/42/r19/k'],
      ['GET', '/u/42/who?x=1'],
      ['GET', '/p/42/r19/k'],
      ['GET', '/p/42/r20/k'],
    ],
    [
      '200 r19,r19 /u/42|/r19/:id|{"uid":"42","id":"k"}',
      '200 /u/42|/u/42/who?x=1|{"uid":"42"}',
      '200 r19,r19 /p/42|/r19/:id|{"id":"k"}',
      '404',
    ],
  )
})

test('route-call: app.all, regex, splat, optional and multi-path layers stay in order', async () => {
  const app = express()
  app.all('/a1/:id', t('all-a1'))
  table(app, 130, 'a')
  app.get(/^\/re\/(\d+)$/, (req, res) => res.send(`re:${req.params[0]}`))
  app.get('/files/*path', (req, res) => res.send(`splat:${[].concat(req.params.path).join('/')}`))
  app.get(['/m/:x', '/n/:x'], (req, res) => res.send(`arr:${req.params.x}`))
  app.get('/opt{/:o}', (req, res) => res.send(`opt:${req.params.o}`))
  app.get('/a2/:id', end('late-a2'))
  app.all('/a3/:id', (req, res) => res.send(`all a3 ${req.method}`))
  app.put('/a3/:id', (req, res) => res.send('put a3 never'))
  app.get('/a1/:id', end('late-a1'))
  await check(
    app,
    [
      ['GET', '/re/17'],
      ['GET', '/files/a/b'],
      ['GET', '/n/9'],
      ['GET', '/opt'],
      ['GET', '/opt/5'],
      ['GET', '/a1/z'],
      ['GET', '/a2/z'],
      ['PUT', '/a3/z'],
      ['DELETE', '/a3/z'],
    ],
    [
      '200 re:17',
      '200 splat:a/b',
      '200 arr:9',
      '200 opt:undefined',
      '200 opt:5',
      '200 all-a1,a1,late-a1 |/a1/:id|{"id":"z"}',
      '200 a2,late-a2 |/a2/:id|{"id":"z"}',
      '200 all a3 PUT',
      '200 all a3 DELETE',
    ],
  )
})

test('route-call: case sensitive and strict routing', async () => {
  const strict = express()
  strict.enable('case sensitive routing')
  strict.enable('strict routing')
  table(strict)
  strict.get('/c/:id', end('c'))
  const loose = express()
  table(loose)
  loose.get('/c/:id', end('c'))
  const reqs = [
    ['GET', '/c/x'],
    ['GET', '/C/x'],
    ['GET', '/c/x/'],
  ]
  await check(strict, reqs, ['200 c |/c/:id|{"id":"x"}', '404', '404'])
  await check(
    loose,
    reqs,
    [1, 2, 3].map(() => '200 c |/c/:id|{"id":"x"}'),
  )
})

test('route-call: errors reach the 4-arity handler, and routes are skipped while an error is pending', async () => {
  const app = express()
  table(app)
  app.get('/boom/:id', () => {
    throw new Error('boom')
  })
  app.get('/boom/:id', (req, res) => res.send('skipped while error pending'))
  app.get('/async/:id', async () => {
    throw new Error('async boom')
  })
  app.get('/next/:id', (req, res, next) => next(new Error(`next ${req.params.id}`)))
  table(app, 130, 'e')
  app.use((err, req, res, next) => res.status(500).send(`handled:${err.message}`))
  app.get('/after/:id', end('after'))
  app.get('/e19/:id', end('e19-late'))
  await check(
    app,
    [
      ['GET', '/boom/1'],
      ['GET', '/async/1'],
      ['GET', '/next/2'],
      ['GET', '/e19/1'],
      ['GET', '/after/1'],
    ],
    [
      '500 handled:boom',
      '500 handled:async boom',
      '500 handled:next 2',
      '200 e19,e19-late |/e19/:id|{"id":"1"}',
      '200 after |/after/:id|{"id":"1"}',
    ],
  )
})

test('route-call: a req.url rewrite before or after the matched route reaches the layers of the new url', async () => {
  const app = express()
  app.use((req, res, next) => {
    if (req.url === '/old/5') req.url = '/r13/5'
    next()
  })
  app.get('/r2/:id', end('r2-early'))
  const rewrite = (to) => (req, res, next) => {
    req.url = to(req)
    next()
  }
  table(app)
  app.get(
    '/w1/:id',
    rewrite((req) => `/late-a/${req.params.id}`),
  ) // to a layer registered later, not in the table
  app.get(
    '/w2/:id',
    rewrite((req) => `/r15/${req.params.id}`),
  ) // to a later table route
  app.get(
    '/w3/:id',
    rewrite(() => '/r2/back'),
  ) // to an EARLIER route: Express never goes back
  app.get(
    '/w4/:id',
    rewrite((req) => `/w4/${req.params.id}?q=1`),
  ) // same pathname, new query
  app.use(
    '/mount',
    rewrite(() => '/r16/inside'),
  ) // inside a mount: next() restores the prefix first
  table(app, 130, 'w')
  app.get('/r13/:id', end('r13-late'))
  app.get('/late-a/:id', end('late-a'))
  app.get('/mount/r16/:id', end('mount-r16'))
  app.get('/r15/:id', end('r15-late'))
  app.get('/r16/:id', end('r16-late'))
  app.get('/w4/:id', end('w4-end'))
  await check(
    app,
    [
      ['GET', '/old/5'],
      ['GET', '/w1/7'],
      ['GET', '/w2/8'],
      ['GET', '/w3/9'],
      ['GET', '/w4/3'],
      ['GET', '/mount/anything'],
    ],
    [
      '200 r13,r13-late |/r13/:id|{"id":"5"}',
      '200 late-a |/late-a/:id|{"id":"7"}',
      '200 r15-late |/r15/:id|{"id":"8"}',
      '404',
      '200 w4,w4-end |/w4/:id|{"id":"3"}',
      '200 mount-r16 |/mount/r16/:id|{"id":"inside"}',
    ],
  )
})

test('route-call: routes added after listen and during a request are seen in order', async () => {
  const app = express()
  table(app)
  app.get('/grow/:id', (req, res, next) => {
    app.get('/grow/:id', (rq, rs) => rs.send(`grown ${rq.params.id}`)) // appended mid-request
    next()
  })
  const s = await start(app)
  try {
    app.get('/after-listen/:id', (req, res) => res.send(`al ${req.params.id}`))
    assert.deepEqual(
      await hit(s.base, [
        ['GET', '/after-listen/1'],
        ['GET', '/grow/2'],
        ['GET', '/grow/3'],
        ['GET', '/r19/4'],
      ]),
      ['200 al 1', '200 grown 2', '200 grown 3', '404'],
    )
  } finally {
    await s.close()
  }
})

test('route-call: a layer replaced in place (same stack length) is not served from a stale view', async () => {
  const app = express()
  table(app)
  app.use('/api', (req, res) => res.send('old'))
  const s = await start(app)
  try {
    assert.deepEqual(await hit(s.base, [['GET', '/api/v']]), ['200 old'])
    app.router.stack.splice(-1, 1) // hot reload: remove the layer, add its replacement
    app.use('/api', (req, res) => res.send('new'))
    assert.deepEqual(await hit(s.base, [['GET', '/api/v']]), ['200 new'])
  } finally {
    await s.close()
  }
})

test('route-call: a route added after a req.url rewrite, in the same request, is seen', async () => {
  const app = express()
  table(app)
  app.get('/a/:id', (req, res, next) => {
    req.url = '/b/1'
    next()
  })
  app.get('/b/:id', (req, res, next) => {
    app.get('/b/:id', (rq, rs) => rs.send('grown'))
    next()
  })
  await check(app, [['GET', '/a/1']], ['200 grown'])
})

test('route-call: a bad percent escape in a candidate param is a 400 for the error handler', async () => {
  const app = express()
  table(app)
  app.get('/dec/:id', end('dec'))
  app.use((err, req, res, next) => res.status(err.status ?? 500).send(`err ${err.status}`))
  await check(
    app,
    [
      ['GET', '/dec/%E0%A4%A'],
      ['GET', '/dec/ok'],
    ],
    ['400 err 400', '200 dec |/dec/:id|{"id":"ok"}'],
  )
})

test('route-call: a nested router that grows during a request is served', async () => {
  const app = express()
  const api = express.Router()
  table(api)
  api.get('/grow/:id', (req, res, next) => {
    api.get('/grow/:id', (rq, rs) => rs.send('nested grown'))
    next()
  })
  app.use('/api', api)
  await check(
    app,
    [
      ['GET', '/api/grow/1'],
      ['GET', '/api/grow/2'],
    ],
    ['200 nested grown', '200 nested grown'],
  )
})

test('route-call: interleaved requests on one router keep their own view', async () => {
  const app = express()
  table(app)
  const slow = (ms) => (req, res, next) => setTimeout(next, ms)
  app.get('/s1/:id', slow(60), (req, res, next) => {
    req.url = '/s3/moved' // rewritten after the other request has run through the same router
    next()
  })
  app.get('/s2/:id', end('s2'))
  app.get('/s3/:id', end('s3'))
  const s = await start(app)
  try {
    const [a, b, c] = await Promise.all(['/s1/a', '/s2/b', '/s2/c'].map((p) => fetch(s.base + p).then((r) => r.text())))
    assert.deepEqual([a, b, c], ['s3 |/s3/:id|{"id":"moved"}', 's2 |/s2/:id|{"id":"b"}', 's2 |/s2/:id|{"id":"c"}'])
  } finally {
    await s.close()
  }
})

// Structural check, express-rs only: the matched route is found without testing the whole table.
test('route-call: 1,000 routes cost a handful of layer matches per request', { skip: isExpress }, async () => {
  const app = express()
  for (let i = 0; i < 1000; i++) app.get(`/r${i}/:id`, (req, res) => res.send(String(i)))
  const s = await start(app)
  try {
    await fetch(`${s.base}/r1/1`) // builds the index
    let calls = 0
    for (const layer of app.router.stack) {
      const match = layer.match
      layer.match = function (path) {
        calls++
        return match.call(this, path)
      }
    }
    assert.equal(await (await fetch(`${s.base}/r987/42`)).text(), '987')
    assert.ok(calls <= 12, `${calls} layer.match calls for one request`)
  } finally {
    await s.close()
  }
})
