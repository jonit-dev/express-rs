import assert from 'node:assert/strict'
import { test } from 'node:test'
import { express, isExpress, start } from './_target.mjs'

test('AC-1: nested routers report baseUrl, originalUrl, path and params', async () => {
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
  const s = await start(app)
  try {
    const r = await fetch(`${s.base}/api/v2/users/42?x=1&y=a`)
    assert.equal(r.status, 200)
    assert.deepEqual(await r.json(), {
      baseUrl: '/api/v2/users',
      originalUrl: '/api/v2/users/42?x=1&y=a',
      path: '/42',
      params: { ver: '2', id: '42' },
      query: { x: '1', y: 'a' },
    })
  } finally {
    await s.close()
  }
})

test('app.route chain, methods, headers and res helpers', async () => {
  const app = express()
  app
    .route('/item')
    .get((req, res) => res.set('X-Got', req.get('X-Probe') ?? 'none').send('got'))
    .post(express.json(), (req, res) => res.status(201).json({ echo: req.body }))
    .delete((req, res) => res.sendStatus(204))
  app.get('/go', (req, res) => res.redirect('/item'))
  app.all('/any', (req, res) => res.type('text').end(req.method))
  const s = await start(app)
  try {
    let r = await fetch(`${s.base}/item`, { headers: { 'X-Probe': 'hi' } })
    assert.equal(r.status, 200)
    assert.equal(r.headers.get('x-got'), 'hi')
    assert.equal(r.headers.get('x-powered-by'), 'Express')
    assert.match(r.headers.get('etag'), /^W\//)
    assert.equal(await r.text(), 'got')

    r = await fetch(`${s.base}/item`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ a: [1, 2] }),
    })
    assert.equal(r.status, 201)
    assert.deepEqual(await r.json(), { echo: { a: [1, 2] } })

    r = await fetch(`${s.base}/item`, { method: 'DELETE' })
    assert.equal(r.status, 204)

    r = await fetch(`${s.base}/go`, { redirect: 'manual' })
    assert.equal(r.status, 302)
    assert.equal(r.headers.get('location'), '/item')
    await r.arrayBuffer()

    r = await fetch(`${s.base}/any`, { method: 'PUT' })
    assert.equal(await r.text(), 'PUT')

    r = await fetch(`${s.base}/item`, { method: 'HEAD' })
    assert.equal(r.status, 200)
    assert.equal(r.headers.get('content-length'), '3')
  } finally {
    await s.close()
  }
})

test('header injection: CR/LF in a header value throws, as in Node', async () => {
  const app = express()
  app.get('/inject', (req, res) => {
    try {
      res.setHeader('X-A', 'a\nSet-Cookie:evil=1')
      res.send('accepted')
    } catch (err) {
      res.status(400).send(err.code)
    }
  })
  const s = await start(app)
  try {
    const r = await fetch(`${s.base}/inject`)
    assert.equal(r.headers.get('set-cookie'), null)
    assert.equal(await r.text(), 'ERR_INVALID_CHAR')
  } finally {
    await s.close()
  }
})

// Stricter than Node: Node 24 sends the late array value as is (a second Set-Cookie reaches the
// client). express-rs re-checks arrays when it serializes the head, so the injection never leaves.
test('header injection: an array value changed after setHeader is checked again at send', {
  skip: isExpress,
}, async () => {
  const app = express()
  app.get('/late', (req, res) => {
    const values = ['a']
    res.setHeader('X-A', values)
    values.push('b\r\nSet-Cookie: evil=1')
    res.send('sent')
  })
  const s = await start(app)
  try {
    const r = await fetch(`${s.base}/late`).catch(() => null) // the connection may close instead
    assert.equal(r?.headers.get('set-cookie') ?? null, null)
  } finally {
    await s.close()
  }
})

// agy RX-21 core gate #3: listen() must not create the router early. Express builds it on first use, with
// the routing settings of that moment, so settings enabled after listen() still apply.
test('case sensitive routing enabled after listen() applies to routes added later', async () => {
  const app = express()
  const s = await start(app)
  try {
    app.enable('case sensitive routing')
    app.get('/Users', (req, res) => res.send('ok'))
    assert.equal((await fetch(`${s.base}/Users`)).status, 200)
    assert.equal((await fetch(`${s.base}/users`)).status, 404)
  } finally {
    await s.close()
  }
})
