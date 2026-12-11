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
