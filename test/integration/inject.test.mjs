import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import request from 'supertest'
import { express, isExpress, start } from './_target.mjs'

const require = createRequire(import.meta.url)
const { RustServer, UvServer } = require('../../index.js')

function buildRoutingApp() {
  const app = express()
  const api = express.Router()
  const users = express.Router({ mergeParams: true })
  users.get('/:id', (req, res) => {
    res.json({
      baseUrl: req.baseUrl,
      originalUrl: req.originalUrl,
      path: req.path,
      params: req.params,
      query: req.query,
    })
  })
  api.use('/v:ver/users', users)
  app.use('/api', api)

  app.use(express.json())
  app.post('/users/:id', (req, res) => {
    res
      .status(201)
      .set('X-Echo', req.get('X-Probe') ?? 'none')
      .json({
        id: req.params.id,
        body: req.body,
        query: req.query,
      })
  })
  app.get('/search', (req, res) => {
    res.json({ query: req.query, token: req.get('x-token') ?? null })
  })
  return app
}

async function withListenGuard(app, fn) {
  let calls = 0
  const origAppListen = app.listen
  const origNetListen = net.Server.prototype.listen
  const origRustListen = RustServer.prototype.listen
  const origUvListen = UvServer?.prototype.listen
  const bump = () => {
    calls++
    throw new Error('listen should not be called during app.inject()')
  }
  app.listen = bump
  net.Server.prototype.listen = bump
  RustServer.prototype.listen = bump
  if (UvServer) UvServer.prototype.listen = bump
  try {
    await fn()
    assert.equal(calls, 0)
  } finally {
    app.listen = origAppListen
    net.Server.prototype.listen = origNetListen
    RustServer.prototype.listen = origRustListen
    if (UvServer) UvServer.prototype.listen = origUvListen
  }
}

test('AC-1: app.inject dispatches GET, POST payload, headers, query, and 404 without opening a port', {
  skip: isExpress,
}, async () => {
  const app = buildRoutingApp()
  await withListenGuard(app, async () => {
    const r1 = await app.inject('/api/v2/users/42?x=1&y=a')
    assert.equal(r1.statusCode, 200)
    assert.equal(r1.headers['x-powered-by'], 'Express')
    assert.deepEqual(r1.json(), {
      baseUrl: '/api/v2/users',
      originalUrl: '/api/v2/users/42?x=1&y=a',
      path: '/42',
      params: { ver: '2', id: '42' },
      query: { x: '1', y: 'a' },
    })

    const r2 = await app.inject({
      method: 'POST',
      url: '/users/7',
      headers: { 'X-Probe': 'ok' },
      query: { role: 'admin' },
      payload: { name: 'Ada' },
    })
    assert.equal(r2.statusCode, 201)
    assert.equal(r2.headers['x-echo'], 'ok')
    assert.match(r2.headers['content-type'], /application\/json/)
    assert.equal(typeof r2.body, 'string')
    assert.equal(r2.payload, r2.body)
    assert.equal(Buffer.isBuffer(r2.rawPayload), true)
    assert.deepEqual(r2.json(), { id: '7', body: { name: 'Ada' }, query: { role: 'admin' } })

    const r3 = await app.inject({
      url: '/search',
      query: { q: 'hi', tag: ['a', 'b'] },
      headers: { 'X-Token': 'secret' },
    })
    assert.equal(r3.statusCode, 200)
    assert.deepEqual(r3.json(), { query: { q: 'hi', tag: ['a', 'b'] }, token: 'secret' })

    const r4 = await app.inject('/nope')
    assert.equal(r4.statusCode, 404)
    assert.equal(r4.headers['content-security-policy'], "default-src 'none'")
    assert.match(r4.body, /<pre>Cannot GET \/nope<\/pre>/)

    const r5 = await app.inject().get('/search').query({ q: 'chain' })
    assert.equal(r5.statusCode, 200)
    assert.deepEqual(r5.json(), { query: { q: 'chain' }, token: null })
  })
})

test('inject preserves AsyncLocalStorage context across async handlers', {
  skip: isExpress,
}, async () => {
  const als = new AsyncLocalStorage()
  const app = express()
  app.get('/als', async (req, res) => {
    await new Promise((r) => setTimeout(r, 5))
    res.json({ id: als.getStore()?.id ?? null })
  })
  app.post(
    '/als-mw',
    (req, res, next) => als.run({ id: 'mw-7' }, next),
    async (req, res) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      await new Promise((r) => req.on('end', r))
      res.json({ id: als.getStore()?.id ?? null, body: Buffer.concat(chunks).toString() })
    },
  )

  const res = await als.run({ id: 'req-99' }, () => app.inject('/als'))
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json(), { id: 'req-99' })

  const mwRes = await app.inject({ method: 'POST', url: '/als-mw', payload: 'hello' })
  assert.equal(mwRes.statusCode, 200)
  assert.deepEqual(mwRes.json(), { id: 'mw-7', body: 'hello' })
})

test('AC-2: sync throw, async throw, and next(err) reach error middleware via inject()', {
  skip: isExpress,
}, async () => {
  const app = express()
  app.get('/sync', () => {
    throw new Error('sync')
  })
  app.get('/async', async () => {
    await new Promise((r) => setTimeout(r, 5))
    throw new Error('async')
  })
  app.get('/next', (req, res, next) => next(new Error('next')))
  app.use((err, req, res, next) => {
    res.status(418).set('X-Err', '1').json({ msg: err.message })
  })

  for (const [url, msg] of [
    ['/sync', 'sync'],
    ['/async', 'async'],
    ['/next', 'next'],
  ]) {
    const res = await app.inject(url)
    assert.equal(res.statusCode, 418, url)
    assert.equal(res.headers['x-err'], '1', url)
    assert.deepEqual(res.json(), { msg }, url)
  }

  const bare = express()
  bare.set('env', 'production')
  bare.get('/async', async () => {
    throw new Error('unhandled')
  })
  const fallback = await bare.inject('/async')
  assert.equal(fallback.statusCode, 500)
  assert.match(fallback.body, /<pre>Internal Server Error<\/pre>/)
})

test('mounted sub-apps, JS fallbacks for native middleware, and isolation from listen()/supertest()', {
  skip: isExpress,
}, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'express-rs-inject-'))
  fs.writeFileSync(path.join(dir, 'hello.txt'), 'static ok')
  try {
    const app = express()
    app.use(express.cors())
    app.use(express.compression({ threshold: 10 }))
    app.use('/assets', express.static(dir))
    const sub = express()
    sub.set('who', 'sub')
    sub.get('/hello', (req, res) => res.send(`${req.app.get('who')} ${req.baseUrl} ${req.app.mountpath}`))
    app.use('/sub', sub)
    app.get('/sub/fall', (req, res) => res.send(`parent ${req.get('x-a')}`))
    app.get('/big', (req, res) => res.send('a'.repeat(128)))

    const pre = await app.inject('/sub/hello')
    assert.equal(pre.statusCode, 200)
    assert.equal(pre.body, 'sub /sub /sub')

    const fall = await app.inject({ url: '/sub/fall', headers: { 'x-a': 'yes' } })
    assert.equal(fall.statusCode, 200)
    assert.equal(fall.body, 'parent yes')

    const file = await app.inject('/assets/hello.txt')
    assert.equal(file.statusCode, 200)
    assert.equal(file.body, 'static ok')

    const comp = await app.inject({ url: '/big', headers: { 'accept-encoding': 'gzip' } })
    assert.equal(comp.statusCode, 200)
    assert.equal(comp.headers['content-encoding'], 'gzip')

    const cors = await app.inject({ method: 'OPTIONS', url: '/big' })
    assert.equal(cors.statusCode, 204)
    assert.equal(cors.headers['access-control-allow-origin'], '*')

    // Inject must not corrupt prototypes used by app.listen() or supertest(app).
    const st = await request(app).get('/sub/hello').expect(200)
    assert.equal(st.text, 'sub /sub /sub')

    const s = await start(app)
    try {
      const live = await fetch(`${s.base}/sub/hello`)
      assert.equal(live.status, 200)
      assert.equal(await live.text(), 'sub /sub /sub')
      const post = await app.inject('/sub/hello')
      assert.equal(post.statusCode, 200)
      assert.equal(post.body, 'sub /sub /sub')
    } finally {
      await s.close()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
