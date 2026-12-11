import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import http from 'node:http'
import { test } from 'node:test'
import { express, isExpress, start } from './_target.mjs'

// RX-30: res.json() takes a lean path for the stock settings and must answer exactly as Express does.
function call(base, path, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    http
      .request(base + path, { method, headers, agent: false }, (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          const names = res.rawHeaders.filter((_, i) => i % 2 === 0).map((n) => n.toLowerCase())
          resolve({ status: res.statusCode, headers: res.headers, names, text: Buffer.concat(chunks).toString() })
        })
      })
      .on('error', reject)
      .end()
  })
}

const weak = (s) => `W/"${Buffer.byteLength(s).toString(16)}-${crypto.hash('sha1', s, 'base64').slice(0, 27)}"`

function makeApp() {
  const app = express()
  app.disable('x-powered-by')
  app.get('/plain', (req, res) => res.json({ a: 1, e: 'é' }))
  app.post('/plain', (req, res) => res.status(201).json({ a: 1, e: 'é' }))
  app.get('/ct', (req, res) => res.set('Content-Type', 'application/vnd.api+json').json({ a: 1 }))
  app.get('/etag', (req, res) => res.set('ETag', '"mine"').json({ a: 1 }))
  app.get('/none', (req, res) => res.json(undefined))
  app.get('/patched', (req, res) => {
    const send = res.send
    res.send = function (body) {
      res.setHeader('x-patched', '1')
      return send.call(this, body)
    }
    res.json({ a: 1 })
  })
  app.get('/late', (req, res) => {
    res.end('x')
    try {
      res.json({ a: 1 })
    } catch (err) {
      res.locals.error = err.code
    }
  })
  return app
}

test('stock res.json(): same headers, order, length and ETag as Express', async () => {
  const s = await start(makeApp())
  try {
    const body = '{"a":1,"e":"é"}'
    const r = await call(s.base, '/plain')
    assert.equal(r.status, 200)
    assert.equal(r.text, body)
    assert.equal(r.headers['content-type'], 'application/json; charset=utf-8')
    assert.equal(r.headers['content-length'], String(Buffer.byteLength(body)))
    assert.equal(r.headers.etag, weak(body))
    const order = r.names.filter((n) => ['content-type', 'content-length', 'etag'].includes(n))
    assert.deepEqual(order, ['content-type', 'content-length', 'etag'])
    const post = await call(s.base, '/plain', { method: 'POST' })
    assert.equal(post.status, 201)
    assert.equal(post.headers.etag, weak(body))
  } finally {
    await s.close()
  }
})

test('res.json() keeps Express answers for HEAD, conditional GET and a preset Content-Type or ETag', async () => {
  const s = await start(makeApp())
  try {
    const body = '{"a":1,"e":"é"}'
    const head = await call(s.base, '/plain', { method: 'HEAD' })
    assert.equal(head.text, '')
    assert.equal(head.headers['content-length'], String(Buffer.byteLength(body)))
    const hit = await call(s.base, '/plain', { headers: { 'if-none-match': weak(body) } })
    assert.equal(hit.status, 304)
    assert.equal(hit.text, '')
    assert.equal(hit.headers['content-type'], undefined)
    const miss = await call(s.base, '/plain', { headers: { 'if-none-match': '"zz"' } })
    assert.equal(miss.status, 200)
    assert.equal((await call(s.base, '/ct')).headers['content-type'], 'application/vnd.api+json; charset=utf-8')
    assert.equal((await call(s.base, '/etag')).headers.etag, '"mine"')
    const none = await call(s.base, '/none')
    assert.equal(none.text, '')
    assert.equal(none.headers['content-length'], '0')
  } finally {
    await s.close()
  }
})

test('res.json() honours the json and etag settings and a patched res.send', async () => {
  const app = makeApp()
  const s = await start(app)
  try {
    assert.equal((await call(s.base, '/patched')).headers['x-patched'], '1')
    app.set('json spaces', 2)
    assert.equal((await call(s.base, '/plain')).text, '{\n  "a": 1,\n  "e": "é"\n}')
    app.set('json spaces', undefined)
    app.set('etag', 'strong')
    assert.ok(!(await call(s.base, '/plain')).headers.etag.startsWith('W/'))
    app.set('etag', false)
    assert.equal((await call(s.base, '/plain')).headers.etag, undefined)
    app.set('etag', () => '"custom"')
    assert.equal((await call(s.base, '/plain')).headers.etag, '"custom"')
  } finally {
    await s.close()
  }
})

// A lone express-rs check: the stock shape sets its headers without res.get, any other shape goes through it. (A patched res.set or
// res.setHeader also leaves the lean path: see lowering-parity 'res.setHeader patched'.)
test('stock res.json() takes the lean path (no res.get), a custom etag does not', { skip: isExpress }, async () => {
  let calls = 0
  const app = express()
  app.use((req, res, next) => {
    const get = res.get
    res.get = function (...args) {
      calls++
      return get.apply(this, args)
    }
    next()
  })
  app.disable('x-powered-by')
  app.get('/j', (req, res) => res.json({ a: 1 }))
  const s = await start(app)
  try {
    await call(s.base, '/j')
    assert.equal(calls, 0)
    app.set('etag', () => '"c"')
    await call(s.base, '/j')
    assert.ok(calls > 0)
  } finally {
    await s.close()
  }
})
