import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createRequire } from 'node:module'
import net from 'node:net'
import { test } from 'node:test'
import { express, isExpress, start } from './_target.mjs'

const native = createRequire(import.meta.url)('../../index.js')

function post(s, body, path = '/events', headers = {}) {
  return fetch(s.base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body })
}

test('JSON handlers keep closure state, validation, CORS, ETags and error order', async () => {
  const app = express()
  const cors = isExpress ? createRequire(import.meta.url)('cors') : express.cors
  app.use(cors())
  app.use(express.json({ limit: 128 }))
  let calls = 0
  function validate(body) {
    calls++
    if (body.fail) throw new Error('bad event')
    return !body.name
  }
  app.post('/events', (req, res) => {
    const missing = validate(req.body)
    if (missing) return res.status(422).json({ missing })
    const { name } = req.body
    res.status(202).json({ name, calls })
  })
  app.use((err, req, res, _next) => res.status(err.status || 409).json({ message: err.message, body: req.body }))
  const s = await start(app)
  try {
    const before = native.replyFrameCount()
    const ok = await post(s, '{"name":"雪"}')
    assert.equal(ok.status, 202)
    assert.equal(ok.headers.get('access-control-allow-origin'), '*')
    assert.match(ok.headers.get('etag'), /^W\//)
    assert.deepEqual(await ok.json(), { name: '雪', calls: 1 })
    if (!isExpress) assert.equal(native.replyFrameCount(), before, 'synchronous JSON needs no reply frame')
    assert.equal((await post(s, '{}')).status, 422)
    const bad = await post(s, '{"fail":true}')
    assert.equal(bad.status, 409)
    assert.deepEqual(await bad.json(), { message: 'bad event', body: { fail: true } })
    assert.equal((await post(s, '{')).status, 400)
    assert.equal((await post(s, JSON.stringify({ name: 'x'.repeat(130) }))).status, 413)
    assert.equal((await post(s, '{}', '/other')).status, 404)
    assert.equal(calls, 3)
  } finally {
    await s.close()
  }
})

test('concurrent JSON, malformed bodies, other routes and handler throws stay isolated', async () => {
  const app = express()
  app.use(express.json())
  let calls = 0
  function transform(value) {
    calls++
    if (value % 4 === 0) throw new Error('rejected')
    return value * 2
  }
  app.post('/events', (req, res) => res.json({ value: transform(req.body.id) }))
  app.post('/other', (req, res) => res.json({ value: req.body.id }))
  app.use((err, req, res, _next) => res.status(err.status || 409).json({ value: req.body?.id }))
  const s = await start(app)
  try {
    await Promise.all(
      Array.from({ length: 80 }, async (_, id) => {
        const kind = id % 4
        const r = await post(s, kind === 1 ? '{' : JSON.stringify({ id }), kind === 2 ? '/other' : '/events')
        assert.equal(r.status, [409, 400, 200, 200][kind])
        assert.equal((await r.json()).value, [id, undefined, id, id * 2][kind])
      }),
    )
    assert.equal(calls, 40)
  } finally {
    await s.close()
  }
})

test('JSON dispatch respects changes at listen and between requests', async () => {
  const app = express()
  app.use(express.json())
  app.post('/events', (req, res) => res.json({ value: req.body.id }))
  const s = await start(app)
  try {
    const body = '{"id":2}'
    assert.equal(await (await post(s, body)).text(), '{"value":2}')
    app.set('json spaces', 2)
    assert.equal(await (await post(s, body)).text(), '{\n  "value": 2\n}')
    app.set('json spaces', 0)
    const end = app.response.end
    app.response.end = function (...args) {
      this.setHeader('x-ended', 'yes')
      return end.apply(this, args)
    }
    assert.equal((await post(s, body)).headers.get('x-ended'), 'yes')
  } finally {
    await s.close()
  }
})

function request(id) {
  const body = JSON.stringify({ id })
  return `POST /events HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`
}

test('a complete JSON POST can be followed by a split body and a pipeline', { timeout: 5000 }, async () => {
  const app = express()
  app.use(express.json())
  let calls = 0
  app.post('/events', (req, res) => res.json({ id: req.body.id, calls: ++calls }))
  app.get('/', (_req, res) => res.end('done'))
  const s = await start(app)
  const socket = net.connect(new URL(s.base).port, '127.0.0.1')
  try {
    socket.write(request(1))
    let text = ''
    let sent = false
    for await (const chunk of socket) {
      text += chunk
      if (!sent && text.includes('"calls":1}')) {
        sent = true
        socket.write(request(2).slice(0, -2))
        await new Promise((resolve) => setTimeout(resolve, 20))
        socket.write(
          `${request(2).slice(-2) + request(3)}GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`,
        )
      }
    }
    assert.deepEqual(
      text.match(/\{"id":\d,"calls":\d\}/g),
      [1, 2, 3].map((id) => JSON.stringify({ id, calls: id })),
    )
    assert.ok(text.endsWith('done'))
  } finally {
    socket.destroy()
    await s.close()
  }
})

test('a handler closing the listener can finish its current JSON reply', { timeout: 5000 }, async () => {
  const app = express()
  app.use(express.json())
  function finish(id) {
    s.server.close()
    return id
  }
  app.post('/events', (req, res) => res.json({ id: finish(req.body.id) }))
  const s = await start(app)
  const socket = net.connect(new URL(s.base).port, '127.0.0.1')
  try {
    socket.write(request(7))
    let text = ''
    for await (const chunk of socket) {
      text += chunk
      if (text.endsWith('{"id":7}')) break
    }
    assert.ok(text.endsWith('{"id":7}'), text)
  } finally {
    socket.destroy()
    if (s.server.listening) await s.close()
  }
})

test('a JSON handler sees the listen context, including after a request from another scope', async () => {
  const storage = new AsyncLocalStorage()
  const app = express()
  app.use(express.json())
  app.post('/events', (req, res) => res.json({ scope: storage.getStore(), id: req.body.id }))
  const s = await storage.run('listen', () => start(app))
  try {
    for (const id of [1, 2]) {
      const response = await storage.run('client', () => post(s, JSON.stringify({ id })))
      assert.deepEqual(await response.json(), { scope: 'listen', id })
    }
  } finally {
    await s.close()
  }
})

test('dynamic GET preserves decoded params, repeated queries, conditional requests and errors', async () => {
  const app = express()
  let calls = 0
  function read(id) {
    calls++
    if (id === 'oops') throw new Error('oops')
    return id
  }
  app.get('/events/:name', (req, res) => res.json({ name: read(req.params.name), tags: req.query.tag }))
  app.use((err, req, res, _next) => res.status(err.status || 409).send(err.message))
  const s = await start(app)
  try {
    const before = native.replyFrameCount()
    const url = `${s.base}/events/%E9%9B%AA?tag=a+b&tag=c`
    const r = await fetch(url)
    assert.deepEqual(await r.json(), { name: '雪', tags: ['a b', 'c'] })
    if (!isExpress && process.env.LANE === 'uv') assert.equal(native.replyFrameCount(), before)
    const cached = await fetch(url, { headers: { 'if-none-match': r.headers.get('etag'), 'cache-control': 'private' } })
    assert.equal(cached.status, 304)
    assert.equal((await fetch(`${s.base}/events/oops`)).status, 409)
    assert.equal((await fetch(`${s.base}/events/%zz`)).status, 400)
    assert.equal((await fetch(`${s.base}/other`)).status, 404)
    assert.equal(calls, 3)
  } finally {
    await s.close()
  }
})

test('GET switches to the router for a late param callback or query parser', async () => {
  const app = express()
  let calls = 0
  app.get('/labels/:id', (req, res) => res.json({ id: req.params.id, tag: req.query.tag, n: ++calls }))
  const s = await start(app)
  try {
    const read = async () => (await fetch(`${s.base}/labels/7?tag=x`)).json()
    assert.deepEqual(await read(), { id: '7', tag: 'x', n: 1 })
    app.set('query parser', () => ({ tag: 'custom' }))
    assert.deepEqual(await read(), { id: '7', tag: 'custom', n: 2 })
    app.set('query parser', 'simple')
    app.param('id', (req, _res, next, id) => {
      req.params.id = Number(id)
      next()
    })
    assert.deepEqual(await read(), { id: 7, tag: 'x', n: 3 })
  } finally {
    await s.close()
  }
})

test('GET batches keep native CORS and compression, validators and errors', async () => {
  const app = express()
  const require = createRequire(import.meta.url)
  app.use((isExpress ? require('cors') : express.cors)())
  app.use((isExpress ? require('compression') : express.compression)({ threshold: 1 }))
  let calls = 0
  function read(id) {
    calls++
    if (id === 'bad') throw new Error('bad')
    return id.repeat(20)
  }
  app.get('/names/:id', (req, res) => res.json({ name: read(req.params.id), page: req.query.page }))
  app.use((err, req, res, _next) => res.status(409).send(err.message))
  const s = await start(app)
  try {
    const before = native.replyFrameCount()
    const headers = { 'accept-encoding': 'gzip', origin: 'https://app.example' }
    const url = `${s.base}/names/Zo%C3%AB?page=2`
    const r = await fetch(url, { headers })
    assert.equal(r.headers.get('content-encoding'), 'gzip')
    assert.equal(r.headers.get('access-control-allow-origin'), '*')
    assert.deepEqual(await r.json(), { name: 'Zoë'.repeat(20), page: '2' })
    if (!isExpress && process.env.LANE !== 'uv') assert.equal(native.replyFrameCount(), before)
    const cached = await fetch(url, {
      headers: { ...headers, 'if-none-match': r.headers.get('etag'), 'cache-control': 'private' },
    })
    assert.equal(cached.status, 304)
    const error = await fetch(`${s.base}/names/bad`, { headers })
    assert.equal(error.status, 409)
    assert.equal(error.headers.get('access-control-allow-origin'), '*')
    assert.equal(await error.text(), 'bad')
    assert.equal(calls, 3)
  } finally {
    await s.close()
  }
})

test('concurrent GET requests preserve route order, per-request encoding and middleware boundaries', async () => {
  const app = express()
  app.use((isExpress ? createRequire(import.meta.url)('compression') : express.compression)({ threshold: 64 }))
  const payload = 'hello'.repeat(100)
  let calls = 0
  app.get('/notes/:id', (req, res) => res.json({ id: req.params.id, payload, n: ++calls }))
  app.use((req, res, next) => {
    res.set('X-After', 'yes')
    next()
  })
  app.get('/other/:id', (req, res) => res.json({ id: req.params.id }))
  const s = await start(app)
  try {
    await Promise.all(
      Array.from({ length: 48 }, async (_, id) => {
        const other = id % 3 === 0
        const encoding = id % 2 ? 'gzip' : 'identity'
        const r = await fetch(`${s.base}/${other ? 'other' : 'notes'}/${id}`, {
          headers: { 'accept-encoding': encoding },
        })
        assert.equal(r.headers.get('content-encoding'), !other && id % 2 ? 'gzip' : null)
        assert.equal(r.headers.get('x-after'), other ? 'yes' : null)
        const data = await r.json()
        assert.equal(data.id, String(id))
        assert.equal(data.payload, other ? undefined : payload)
      }),
    )
    assert.equal(calls, 32)
  } finally {
    await s.close()
  }
})

test('unrelated GET paths skip the speculative batch', { skip: isExpress || process.env.LANE === 'uv' }, async (t) => {
  const resume = t.mock.method(native.BatchQueue.prototype, 'resumeJson')
  const app = express()
  let calls = 0
  app.get('/albums/:id', (req, res) => res.json({ id: req.params.id, n: ++calls }))
  app.get('/artists/:id', (req, res) => res.json({ id: req.params.id, n: ++calls }))
  const s = await start(app)
  try {
    assert.deepEqual(await (await fetch(`${s.base}/artists/7`)).json(), { id: '7', n: 1 })
    assert.equal(resume.mock.callCount(), 0)
  } finally {
    await s.close()
  }
})

test('JSON batches hand over fresh Unicode bodies without serialized header lines', async (t) => {
  const flush = !isExpress && process.env.LANE !== 'uv' && t.mock.method(native.BatchQueue.prototype, 'flushJson')
  const app = express()
  app.use(express.json())
  let n = 0
  app.post('/events', (req, res) => res.status(202).json({ label: req.body.label, n: ++n }))
  const s = await start(app)
  try {
    let lastTag
    for (const label of ['雪', 'é'.repeat(5000)]) {
      const r = await post(s, JSON.stringify({ label }))
      assert.equal(r.status, 202)
      const body = await r.text()
      assert.deepEqual(JSON.parse(body), { label, n: lastTag ? 2 : 1 })
      assert.equal(r.headers.get('content-length'), String(Buffer.byteLength(body)))
      assert.equal(r.headers.get('access-control-allow-origin'), null)
      const tag = r.headers.get('etag')
      assert.match(tag, /^W\//)
      assert.notEqual(tag, lastTag)
      lastTag = tag
    }
    if (flush)
      assert.deepEqual(
        flush.mock.calls.map((c) => c.arguments.length),
        [2, 2],
      )
  } finally {
    await s.close()
  }
})
