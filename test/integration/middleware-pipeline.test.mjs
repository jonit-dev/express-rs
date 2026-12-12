import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import dc from 'node:diagnostics_channel'
import http from 'node:http'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import cookieParser from 'cookie-parser'
import cors from 'cors'
import oracle from 'express'
import helmet from 'helmet'
import morgan from 'morgan'
import { express, hasMiddlewareMetadata, isExpress, start } from './_target.mjs'

const origin = 'https://app.example'
const stats = Symbol.for('express-rs.pipelineStats')
const native = createRequire(import.meta.url)('../../index.js')

function request(url, method = 'GET', headers = { origin }, body) {
  return new Promise((resolve, reject) => {
    const client = http.request(url, { method, headers }, (res) => {
      const fields = res.headersDistinct
      for (const name of ['connection', 'keep-alive', 'date']) delete fields[name]
      // As in test/native/cors, hyper strips Content-Length on 204 and Node sends zero.
      if (res.statusCode === 204 && fields['content-length']) {
        assert.deepEqual(fields['content-length'], ['0'])
        delete fields['content-length']
      }
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => {
        text += chunk
      })
      res.on('error', reject)
      res.on('end', () => resolve({ status: res.statusCode, fields, text }))
    })
    client.on('error', reject)
    client.end(body)
  })
}

async function exercise(factory, setup, run) {
  const app = factory()
  const events = []
  const counts = { dispatches: 0, skipped: 0, calls: 0 }
  app[stats] = counts
  setup(app, factory === oracle ? { helmet, cors, ...factory } : factory, events)
  const s = await start(app)
  const before = native.jsDispatchCount()
  try {
    const responses = await run(s.base, app, events, s.server)
    await nextTurn()
    counts.dispatches = native.jsDispatchCount() - before
    return { observed: { responses, events }, counts }
  } finally {
    await s.close()
  }
}

async function compare(setup, run) {
  const expected = await exercise(oracle, setup, run)
  const actual = await exercise(express, setup, run)
  assert.deepEqual(actual.observed, expected.observed)
  return actual.counts
}

// Keep in sync with bench/workloads-app.mjs and the STACK arguments in bench/workloads.sh.
function realistic(app, api, events) {
  let hits = 0
  const items = Array.from({ length: 40 }, (_, i) => ({ id: i, name: `item-${i}`, price: i * 3.5, tags: ['a', 'b'] }))
  app.use(api.helmet())
  app.use(api.cors())
  app.use(cookieParser())
  app.use(api.json())
  app.use(morgan('combined', { stream: { write: (line) => events.push(line.replace(/\[.*?\]/, '[date]')) } }))
  app.get('/api/items/:id', (req, res) => res.json({ id: req.params.id, sid: req.cookies.sid, n: ++hits, items }))
}

test('realistic-stack preserves replies and logs for simple and encoded cookies', async () => {
  const counts = await compare(realistic, async (base, app, logs) => {
    const replies = []
    for (const n of [1, 2, 3]) {
      const cookie = n === 3 ? 'sid=a%62c' : 'sid=abc'
      const reply = await request(`${base}/api/items/7`, 'GET', { origin, cookie })
      assert.equal(reply.status, 200)
      assert.equal(JSON.parse(reply.text).n, n)
      await nextTurn()
      assert.equal(logs.length, n)
      replies.push(reply)
    }
    return replies
  })
  if (isExpress) return
  if (hasMiddlewareMetadata()) assert.deepEqual(counts, { dispatches: 3, skipped: 2, calls: 0, stack: 2 })
  else assert.deepEqual(counts, { dispatches: 3, skipped: 6, calls: 0 })
})

function prefix(app, api) {
  app.use(api.helmet())
  app.use(api.cors())
}

test('a planned GET without header reads makes no header FFI calls', { skip: isExpress }, async (t) => {
  const { Request, headerFfiCalls } = native
  const header = t.mock.method(Request.prototype, 'header')
  const before = headerFfiCalls()
  const { counts } = await exercise(
    express,
    (app, api) => {
      prefix(app, api)
      app.get('/plain', (req, res) => res.json({ ok: true }))
    },
    async (base) => {
      const reply = await request(`${base}/plain`)
      assert.equal(reply.text, '{"ok":true}')
      assert.deepEqual(reply.fields['access-control-allow-origin'], ['*'])
      assert.deepEqual(reply.fields['x-content-type-options'], ['nosniff'])
    },
  )
  assert.equal(headerFfiCalls(), before)
  assert.equal(header.mock.callCount(), 0)
  assert.deepEqual(counts, { dispatches: 1, skipped: 2, calls: 0 })
})

function observe(app, events) {
  app.use(morgan(':method :url :status :res[content-length]', { stream: { write: (line) => events.push(line) } }))
  app.get('/', (req, res) => {
    events.push([res.get('X-Frame-Options'), res.get('Access-Control-Allow-Origin'), res.get('Vary')])
    res.removeHeader('X-Content-Type-Options')
    res.set('X-Frame-Options', 'DENY')
    res.set('Access-Control-Allow-Origin', 'null')
    res.append('Set-Cookie', ['a=1', 'b=2'])
    res.vary('Accept-Encoding')
    res.json({ ok: true })
  })
}

const policies = {
  'Helmet before CORS': prefix,
  'CORS before Helmet'(app, api) {
    app.use(api.cors())
    app.use(api.helmet())
  },
  'duplicate policies'(app, api) {
    prefix(app, api)
    app.use(api.helmet({ frameguard: { action: 'deny' } }))
    app.use(api.cors({ origin }))
  },
  'fixed origin'(app, api) {
    app.use(api.helmet())
    app.use(api.cors({ origin, credentials: true }))
  },
  'dynamic origin'(app, api, events) {
    app.use(api.helmet())
    app.use(
      api.cors({
        origin(value, done) {
          events.push(value)
          setImmediate(done, null, value === origin)
        },
      }),
    )
  },
}

for (const [name, configure] of Object.entries(policies)) {
  test(`${name} preserves preflight order, header changes, multiplicity and conditional GET`, async () => {
    await compare(
      (app, api, events) => {
        configure(app, api, events)
        observe(app, events)
      },
      async (base) => {
        const preflight = await request(base, 'OPTIONS', { origin, 'access-control-request-headers': 'X-Trace' })
        const first = await request(base)
        const cached = await request(base, 'GET', { origin, 'if-none-match': first.fields.etag[0] })
        const other = await request(base, 'GET', { origin: 'https://other.example' })
        assert.deepEqual([preflight.status, first.status, cached.status, other.status], [204, 200, 304, 200])
        return [preflight, first, cached, other]
      },
    )
  })
}

function nested(app, api, events) {
  prefix(app, api)
  const context = new AsyncLocalStorage()
  const router = api.Router()
  app.use((req, res, next) => {
    events.push(req.url)
    req.url = req.url.replace('/old/', '/api/')
    context.run(req.get('x-trace'), next)
  })
  app.use(api.json())
  router.post(
    '/:id',
    (req, res, next) => {
      events.push('skip')
      next('route')
    },
    (req, res) => res.sendStatus(409),
  )
  router.post('/:id', async (req, res) => {
    await nextTurn()
    events.push([req.url, req.originalUrl, req.baseUrl, req.params.id, context.getStore()])
    if (req.body.fail) throw new Error('rejected')
    res.json(req.body)
  })
  app.use('/api', router)
  app.use((err, req, res, next) => {
    events.push([req.url, req.baseUrl, context.getStore()])
    res.status(err.status || 503).json({ error: err.type || err.message })
  })
}

test('rewrites, mounted routers, next(route), parser errors and rejections preserve async context', async () => {
  await compare(nested, async (base) => {
    const replies = []
    for (const [code, body] of [
      [200, '{"value":7}'],
      [400, '{'],
      [503, '{"fail":true}'],
    ]) {
      const headers = { origin, 'content-type': 'application/json', 'x-trace': String(code) }
      const reply = await request(`${base}/old/a%20b?q=1`, 'POST', headers, body)
      assert.equal(reply.status, code)
      replies.push(reply)
    }
    return replies
  })
})

function finish(app, events) {
  app.get('/', (req, res) => {
    events.push('handler')
    res.json({ ok: true })
  })
}

test('a wrapper around Helmet runs before its effects', async () => {
  const counts = await compare(
    (app, api, events) => {
      const inner = api.helmet()
      app.use(function helmetHeaders(req, res, next) {
        events.push(res.get('X-Frame-Options'))
        inner(req, res, next)
      })
      app.use(api.cors())
      finish(app, events)
    },
    (base) => request(base),
  )
  assert.equal(counts.skipped, 0)
})

const edits = {
  'header accessor changing the next middleware'(app) {
    const original = app.response.removeHeader
    Object.defineProperty(app.response, 'removeHeader', {
      get() {
        app.router.stack[1].handle = (req, res) => res.status(401).end('denied')
        return original
      },
    })
  },
  'env getter replacing a middleware'(app) {
    Object.defineProperty(app.settings, 'env', {
      get() {
        app.router.stack[0].handle = (req, res) => res.status(401).end('denied')
        return 'test'
      },
    })
  },
  'powered-by getter replacing a middleware'(app) {
    Object.defineProperty(app.settings, 'x-powered-by', {
      get() {
        app.router.stack[0].handle = (req, res) => res.status(401).end('denied')
        return true
      },
    })
  },
  'params setter'(app, events) {
    Object.defineProperty(app.request, 'params', {
      set() {
        events.push('params')
      },
    })
  },
  'one-shot HTTP subscriber'(app, events) {
    function callback({ response }) {
      events.push('start')
      response.setHeader('X-Powered-By', 'Custom')
      dc.unsubscribe('http.server.request.start', callback)
    }
    dc.subscribe('http.server.request.start', callback)
    return () => dc.unsubscribe('http.server.request.start', callback)
  },
  'locals getter'(app, events) {
    Object.defineProperty(app.response, 'locals', {
      get() {
        events.push(this.getHeader('X-Frame-Options'))
        return {}
      },
    })
  },
  'changed powered-by setting'(app) {
    app.disable('x-powered-by')
  },
  'extra request listener'(app, events, server) {
    server.prependListener('request', (req, res) => events.push(['listener', res.getHeader('X-Frame-Options')]))
  },
  'HTTP diagnostics subscriber'(app, events) {
    const callback = ({ response }) => events.push(['start', response.getHeader('X-Frame-Options')])
    dc.subscribe('http.server.request.start', callback)
    return () => dc.unsubscribe('http.server.request.start', callback)
  },
  'router tracing subscriber'(app, events) {
    const trace = dc.tracingChannel('express.router.request')
    const handlers = { start: () => events.push('router') }
    trace.subscribe(handlers)
    return () => trace.unsubscribe(handlers)
  },
  'replaced layer'(app, events) {
    app.router.stack[0].handle = (req, res, next) => {
      events.push(res.get('X-Frame-Options'))
      next()
    }
  },
  'late registration'(app, events) {
    app.use((req, res, next) => {
      events.push(res.get('X-Frame-Options'))
      next()
    })
    app.router.stack.unshift(app.router.stack.pop())
  },
  'patched response prototype'(app, events) {
    const remove = app.response.removeHeader
    app.response.removeHeader = function removeHeader(name) {
      events.push(name.toLowerCase())
      return remove.call(this, name)
    }
  },
}

for (const [name, edit] of Object.entries(edits)) {
  test(`${name} after listen invalidates the plan before effects`, async () => {
    await compare(
      (app, api, events) => {
        prefix(app, api)
        finish(app, events)
      },
      async (base, app, events, server) => {
        const first = await request(base)
        const before = app[stats].skipped
        const cleanup = edit(app, events, server)
        try {
          const second = await request(base)
          assert.equal(app[stats].skipped, before)
          return [first, second]
        } finally {
          cleanup?.()
        }
      },
    )
  })
}

test('client disconnect reaches the resumed handler exactly once', { timeout: 5000 }, async () => {
  const entered = Promise.withResolvers()
  const closed = Promise.withResolvers()
  const { observed } = await exercise(
    express,
    (app, api, events) => {
      prefix(app, api)
      app.get('/', (req, res) => {
        events.push('handler')
        req.on('aborted', () => events.push('aborted'))
        res.on('close', () => events.push('close'))
        req.on('close', () => closed.resolve())
        entered.resolve()
      })
    },
    async (base) => {
      const client = http.get(base)
      client.on('error', () => {})
      await entered.promise
      client.destroy()
      await closed.promise
    },
  )
  assert.deepEqual(observed.events, ['handler', 'aborted', 'close'])
})

test('preflight respects a replaced leading CORS layer before Helmet', async () => {
  await compare(
    (app, api, events) => {
      app.use(api.cors())
      app.use(api.helmet())
      app.options('/', (req, res) => res.status(202).end())
    },
    async (base, app, events) => {
      edits['replaced layer'](app, events)
      const reply = await request(base, 'OPTIONS')
      assert.equal(reply.status, 202)
      return reply
    },
  )
})

test('large synchronous stacks preserve the router yield point', async () => {
  await compare(
    (app, api, events) => {
      prefix(app, api)
      app.use((req, res, next) => {
        setImmediate(() => events.push('yield'))
        next()
      })
      for (let i = 0; i < 97; i++) app.use((req, res, next) => next())
      finish(app, events)
    },
    (base) => request(base),
  )
})

test('invalid CORS fields reach Express error middleware at request time', async () => {
  await compare(
    (app, api) => {
      app.use(api.helmet())
      app.use(api.cors({ origin: 'a\rb' }))
      app.get('/', (req, res) => res.sendStatus(200))
      app.use((err, req, res, next) => res.status(500).send(err.code))
    },
    async (base) => {
      const reply = await request(base)
      assert.equal(reply.status, 500)
      return reply
    },
  )
})

test('fallback calls both original layers and observes a route registered during next()', async () => {
  const counts = await compare(
    (app, api, events) => {
      prefix(app, api)
      let registered = false
      app.use((req, res, next) => {
        if (!registered) {
          registered = true
          finish(app, events)
        }
        next()
      })
    },
    async (base) => [await request(base), await request(base)],
  )
  if (!isExpress) assert.deepEqual(counts, { dispatches: 2, skipped: 2, calls: 2 })
})

test('copying the CORS factory properties does not grant a wrapper native preflight', async () => {
  await compare(
    (app, api, events) => {
      const inner = api.cors()
      app.use(
        Object.assign((req, res, next) => {
          events.push('wrapper')
          res.setHeader('X-Wrapper', 'ran')
          inner(req, res, next)
        }, inner),
      )
      app.use(api.helmet())
      finish(app, events)
    },
    async (base) => [await request(base, 'OPTIONS'), await request(base)],
  )
})

test('a mounted Helmet policy stays scoped to its mount', async () => {
  const counts = await compare(
    (app, api) => {
      app.use('/nested', api.helmet())
      app.use(api.cors())
      app.use((req, res) => res.json({ path: req.path }))
    },
    async (base) => [await request(base), await request(`${base}/nested`)],
  )
  assert.equal(counts.skipped, 0)
})

test('CORS before Helmet preserves header enumeration order', async () => {
  await compare(
    (app, api) => {
      app.use(api.cors(), api.helmet())
      app.get('/', (req, res) => res.json(res.getHeaderNames()))
    },
    (base) => request(base),
  )
})

test('a route appended at the synchronous dispatch limit runs after the yield', async () => {
  await compare(
    (app, api, events) => {
      prefix(app, api)
      app.use((req, res, next) => {
        setImmediate(() => events.push('yield'))
        finish(app, events)
        next()
      })
      for (let i = 0; i < 97; i++) app.use((req, res, next) => next())
    },
    (base) => request(base),
  )
})
