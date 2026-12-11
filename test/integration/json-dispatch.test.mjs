import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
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
