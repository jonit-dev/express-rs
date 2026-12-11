// RX-21 Phase 2: tier 0 on the libuv lane (sync work only, no JS call): the native 404 and the CORS preflight.
// Every answer is compared byte for byte (status, headers except Date/Connection/Keep-Alive, body) with real
// Express serving the same app, and `jsDispatchCount` proves how many requests reached JS.
// Always runs on the uv lane (the switch is per app). Skipped on real Express and where UvServer does not exist.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import net from 'node:net'
import { test } from 'node:test'
import { isExpress } from './_target.mjs'

const require = createRequire(import.meta.url)
const native = isExpress ? {} : require('../../index.js')
const opts = { skip: isExpress || !native.UvServer }
const rs = require('../../lib/express.js')
const real = require('express')
const realCors = require('cors')

// noLower: these tests count JS calls to prove tier 0; RX-25 lowering would answer the plain routes in Rust too.
const uvApp = () =>
  Object.assign(rs(), { [Symbol.for('express-rs.lane')]: 'uv', [Symbol.for('express-rs.noLower')]: true })
const listen = (app) =>
  new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
const close = (s) => new Promise((r) => s.close(() => r()))

// One raw HTTP/1.1 request on its own connection; the head is parsed, the body kept as bytes.
function raw(port, head, body = '') {
  return new Promise((resolve, reject) => {
    const c = net.connect(port, '127.0.0.1', () =>
      c.write(
        `${head}\r\nHost: x\r\nConnection: close\r\n${body ? `Content-Length: ${body.length}\r\n` : ''}\r\n${body}`,
      ),
    )
    const chunks = []
    c.on('data', (d) => chunks.push(d))
    c.on('error', reject)
    c.on('close', () => {
      const all = Buffer.concat(chunks)
      const at = all.indexOf('\r\n\r\n')
      const lines = all.subarray(0, at).toString().split('\r\n')
      const headers = lines
        .slice(1)
        .map((l) => [l.slice(0, l.indexOf(':')).toLowerCase(), l.slice(l.indexOf(':') + 1).trim()])
        .filter(([k]) => !['date', 'connection', 'keep-alive'].includes(k))
        // hyper never sends Content-Length: 0 with a 204 (RFC 9110 forbids it); Express does.
        .filter(([k]) => !(k === 'content-length' && lines[0].includes(' 204 ')))
        .sort((a, b) => (a[0] + a[1] < b[0] + b[1] ? -1 : 1))
      resolve({ status: lines[0], headers, body: all.subarray(at + 4).toString() })
    })
  })
}

// Builds the same app on real Express and on the uv lane, then sends every request to both.
// Returns how many requests reached JS on the uv lane.
async function sameAnswers({ setup, requests, after }) {
  const apps = [real(), uvApp()]
  const servers = []
  for (const [i, app] of apps.entries()) {
    setup(app, i === 0 ? realCors : rs.cors, i === 0 ? real : rs)
    servers.push(await listen(app))
  }
  try {
    if (after) for (const [i, app] of apps.entries()) after(app, i === 0 ? real : rs)
    const before = native.jsDispatchCount()
    for (const [head, body] of requests) {
      const [want, got] = await Promise.all(servers.map((s) => raw(s.address().port, head, body)))
      assert.deepEqual(got, want, head)
    }
    return native.jsDispatchCount() - before
  } finally {
    await Promise.all(servers.map(close))
  }
}

const noPoweredBy = (app) => {
  app.disable('x-powered-by')
  routes(app)
}
const routes = (app) => {
  app.get('/users/:id', (req, res) => res.json({ id: req.params.id }))
  app.post('/orders', (req, res) => res.status(201).send('created'))
  app.get('/r1/:a/:b', (req, res) => res.send('r1'))
}

test('an unmatched path gets the Express default 404 with 0 JS calls', opts, async () => {
  const calls = await sameAnswers({
    setup: routes,
    requests: [
      ['GET /nope HTTP/1.1'],
      ['GET /nope?x=1&y=2 HTTP/1.1'],
      ['HEAD /nope HTTP/1.1'],
      ['POST /nope HTTP/1.1', '{"a":1}'],
      ['DELETE /a/b/c HTTP/1.1'],
      ['GET / HTTP/1.1'],
      ['GET /users HTTP/1.1'], // a param needs a non-empty segment
      ['GET /users/ HTTP/1.1'],
      ['GET /users/1/extra HTTP/1.1'],
      ['GET /r1/a HTTP/1.1'],
      ['GET //x HTTP/1.1'],
      ['OPTIONS /nope HTTP/1.1'],
    ],
  })
  assert.equal(calls, 0)
})

test('a path some route can match goes to JS, which answers as Express does', opts, async () => {
  const requests = [
    ['GET /users/5 HTTP/1.1'],
    ['GET /USERS/5 HTTP/1.1'], // case-insensitive routing
    ['GET /users/5/ HTTP/1.1'], // loose trailing slash
    ['DELETE /users/5 HTTP/1.1'], // the path matches, the method does not: Express's 404
    ['HEAD /users/5 HTTP/1.1'],
    ['OPTIONS /users/5 HTTP/1.1'], // Allow header
    ['POST /orders HTTP/1.1', '{}'],
    ['GET /r1/a/b HTTP/1.1'],
  ]
  assert.equal(await sameAnswers({ setup: routes, requests }), requests.length)
})

test('paths with characters Express escapes or decodes are left to JS', opts, async () => {
  const requests = [
    ['GET /a%20b HTTP/1.1'],
    ['GET /%3Cscript%3E HTTP/1.1'],
    ['GET /caf%C3%A9 HTTP/1.1'],
    ["GET /a'b HTTP/1.1"],
    ['GET /a&b HTTP/1.1'],
    ['GET /users/a%2Fb HTTP/1.1'], // a matching route: the param is the encoded slash
  ]
  assert.equal(await sameAnswers({ setup: routes, requests }), requests.length)
})

test('x-powered-by off gives a 404 without it, also when turned off after listen', opts, async () => {
  const requests = [['GET /nope HTTP/1.1'], ['HEAD /nope HTTP/1.1']]
  assert.equal(await sameAnswers({ setup: noPoweredBy, requests }), 0)
  assert.equal(await sameAnswers({ setup: routes, after: (app) => app.disable('x-powered-by'), requests }), 0)
})

test('app shapes the table cannot model fall back to the JS walk', opts, async () => {
  const requests = [
    ['GET /nope HTTP/1.1'],
    ['GET /files/a/b HTTP/1.1'],
    ['GET /re/12 HTTP/1.1'],
    ['GET /api/x HTTP/1.1'],
  ]
  const shapes = {
    middleware: (app) => {
      app.use((req, res, next) => next())
      routes(app)
    },
    splat: (app) => {
      routes(app)
      app.get('/files/*path', (req, res) => res.send('splat'))
    },
    regex: (app) => {
      routes(app)
      app.get(/^\/re\/(\d+)$/, (req, res) => res.send('re'))
    },
    mixedParam: (app) => {
      routes(app)
      app.get('/x/:a-:b', (req, res) => res.send('x'))
    },
    router: (app, _c, lib) => {
      const r = lib.Router()
      r.get('/x', (req, res) => res.send('x'))
      app.use('/api', r)
      routes(app)
    },
    catchAll: (app) => {
      routes(app)
      app.use((req, res) => res.status(409).send('caught'))
    },
  }
  for (const [name, setup] of Object.entries(shapes)) {
    assert.equal(await sameAnswers({ setup, requests }), requests.length, name)
  }
})

test('a route or middleware added after listen is never hidden by a stale table', opts, async () => {
  const requests = [['GET /nope HTTP/1.1'], ['GET /late HTTP/1.1'], ['GET /users/9 HTTP/1.1'], ['GET /late2 HTTP/1.1']]
  const calls = await sameAnswers({
    setup: routes,
    after: (app) => {
      app.get('/late', (req, res) => res.send('late'))
      app.use('/late2', (req, res) => res.send('late2 middleware'))
    },
    requests,
  })
  assert.equal(calls, requests.length)
})

test('a CORS preflight is answered without JS, as the cors package does', opts, async () => {
  const preflight = (extra = '') => [
    `OPTIONS /orders HTTP/1.1\r\nOrigin: https://app.example\r\nAccess-Control-Request-Method: POST\r\nAccess-Control-Request-Headers: x-a, content-type${extra}`,
  ]
  const setup = (app, cors, lib) => {
    app.use(cors())
    app.use(lib.json())
    routes(app)
  }
  assert.equal(
    await sameAnswers({ setup, requests: [preflight(), ['OPTIONS /nope HTTP/1.1\r\nOrigin: https://a.example']] }),
    0,
  )
  // A non-preflight request still runs the JS layers and gets the simple-request headers.
  assert.equal(await sameAnswers({ setup, requests: [['GET /users/1 HTTP/1.1\r\nOrigin: https://app.example']] }), 1)
  const origin = (app, cors) => {
    app.use(cors({ origin: 'https://app.example', credentials: true, maxAge: 600 }))
    routes(app)
  }
  assert.equal(await sameAnswers({ setup: origin, requests: [preflight()] }), 0)
})

// agy RX-21 core gate #1: a body parser before cors() runs first in Express, so a preflight that carries a
// body gets the parser's answer (400 on bad JSON), never the native 204.
test('a preflight with a body runs the body parser first, as in Express', opts, async () => {
  const setup = (app, cors, lib) => {
    app.set('env', 'production') // error pages without stack traces, which differ by file path
    app.use(lib.json())
    app.use(cors())
    routes(app)
  }
  const head =
    'OPTIONS /orders HTTP/1.1\r\nOrigin: https://a.example\r\nAccess-Control-Request-Method: POST\r\nContent-Type: application/json'
  await sameAnswers({
    setup,
    requests: [
      [head, '{bad'],
      [head, '{"ok":1}'],
      // Content-Length: 0 still counts as a body for type-is: the parser checks the charset (415 here).
      [`${head}; charset=latin1\r\nContent-Length: 0`],
    ],
  })
  assert.equal(await sameAnswers({ setup, requests: [[head]] }), 0) // no body: still native
})

// agy RX-21 core gate #2: the first of several leading cors() layers answers the preflight.
test('with two leading cors() layers the first one answers the preflight', opts, async () => {
  const setup = (app, cors) => {
    app.use(cors({ origin: 'https://a.example' }))
    app.use(cors({ origin: 'https://b.example' }))
    routes(app)
  }
  const head = 'OPTIONS /orders HTTP/1.1\r\nOrigin: https://a.example\r\nAccess-Control-Request-Method: POST'
  await sameAnswers({ setup, requests: [[head]] })
})

// agy RX-21 core gate #4: an empty Access-Control-Request-Headers gets no Access-Control-Allow-Headers.
test('an empty Access-Control-Request-Headers is not reflected', opts, async () => {
  const setup = (app, cors) => {
    app.use(cors())
    routes(app)
  }
  const head =
    'OPTIONS /orders HTTP/1.1\r\nOrigin: https://a.example\r\nAccess-Control-Request-Method: POST\r\nAccess-Control-Request-Headers: '
  await sameAnswers({ setup, requests: [[head]] })
})
