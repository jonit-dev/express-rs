import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { express, isExpress, onUv, start } from '../integration/_target.mjs'

const streams = isExpress ? () => 0 : createRequire(import.meta.url)('../../index.js').bodyStreamCount

function makeApp() {
  const app = express()
  app.use(express.json({ limit: '1kb' }))
  app.use(express.urlencoded({ extended: false }))
  app.post('/echo', (req, res) => res.json({ body: req.body ?? null }))
  app.use((err, req, res, next) => res.status(err.status).json({ type: err.type }))
  return app
}

const post = (base, body, type, extra = {}) =>
  fetch(`${base}/echo`, { method: 'POST', headers: { 'content-type': type, ...extra }, body })

test('AC-3: valid JSON and urlencoded reach req.body; Rust buffers them (no body stream)', async () => {
  const s = await start(makeApp())
  try {
    const before = streams()
    let r = await post(s.base, JSON.stringify({ a: [1, 2], b: 'x' }), 'application/json')
    assert.deepEqual(await r.json(), { body: { a: [1, 2], b: 'x' } })
    r = await post(s.base, 'a=1&b=two', 'application/x-www-form-urlencoded')
    assert.deepEqual(await r.json(), { body: { a: '1', b: 'two' } })
    if (!isExpress) assert.equal(streams() - before, 0)
  } finally {
    await s.close()
  }
})

test('AC-3: over the limit is 413, malformed JSON is 400, both reach the error handler', async () => {
  const s = await start(makeApp())
  try {
    let r = await post(s.base, JSON.stringify({ pad: 'x'.repeat(2048) }), 'application/json')
    assert.equal(r.status, 413)
    assert.deepEqual(await r.json(), { type: 'entity.too.large' })
    r = await post(s.base, '{"a":', 'application/json')
    assert.equal(r.status, 400)
    assert.deepEqual(await r.json(), { type: 'entity.parse.failed' })
  } finally {
    await s.close()
  }
})

test('a chunked JSON body (no Content-Length) still parses', async () => {
  const s = await start(makeApp())
  try {
    const body = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode('{"chunk'))
        c.enqueue(new TextEncoder().encode('ed":true}'))
        c.close()
      },
    })
    const r = await fetch(`${s.base}/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      duplex: 'half',
    })
    assert.deepEqual(await r.json(), { body: { chunked: true } })
  } finally {
    await s.close()
  }
})

test('AC-7: urlencoded keeps body-parser depth and parameterLimit (CVE-2024-45590)', async () => {
  const app = express()
  app.use(express.urlencoded({ extended: true }))
  app.post('/echo', (req, res) => res.json({ keys: Object.keys(req.body).length }))
  app.use((err, req, res, next) => res.status(err.status).json({ type: err.type }))
  const s = await start(app)
  try {
    const before = streams()
    const deep = `${'a'.repeat(1)}${'[b]'.repeat(40)}=1`
    let r = await post(s.base, deep, 'application/x-www-form-urlencoded')
    assert.equal(r.status, 400)
    assert.deepEqual(await r.json(), { type: 'querystring.parse.rangeError' })
    const many = Array.from({ length: 1001 }, (_, i) => `k${i}=1`).join('&')
    r = await post(s.base, many, 'application/x-www-form-urlencoded')
    assert.equal(r.status, 413)
    assert.deepEqual(await r.json(), { type: 'parameters.too.many' })
    r = await post(
      s.base,
      Array.from({ length: 1000 }, (_, i) => `k${i}=1`).join('&'),
      'application/x-www-form-urlencoded',
    )
    assert.deepEqual(await r.json(), { keys: 1000 })
    if (!isExpress) assert.equal(streams() - before, 0)
  } finally {
    await s.close()
  }
})

test('json(): BOM, empty, charset, array and a bad body each end as body-parser ends them', async () => {
  const s = await start(makeApp())
  try {
    const cases = [
      ['﻿{"a":1}', 'application/json', { body: { a: 1 } }],
      ['', 'application/json', { body: {} }],
      ['[1,2]', 'application/json; charset=UTF-8', { body: [1, 2] }],
      ['{"a":1}', 'application/vnd.api+json', { body: null }], // another type: json() skips it
      ['"str"', 'application/json', { type: 'entity.parse.failed' }], // strict: objects and arrays only
      ['{"a":', 'application/json', { type: 'entity.parse.failed' }],
    ]
    for (const [body, type, want] of cases) {
      const r = await post(s.base, body, type)
      assert.deepEqual(await r.json(), want, `${JSON.stringify(body)} as ${type}`)
    }
    // A content-encoded body is not utf-8 JSON text: json() inflates it (here: an encoding it does not know).
    const r = await post(s.base, '{"a":1}', 'application/json', { 'content-encoding': 'x-unknown' })
    assert.equal(r.status, 415)
  } finally {
    await s.close()
  }
})

// Rust checks the type while handing over the body: json() reads no request header of its own. The libuv lane
// buffers every small body; the Tokio lane only for a json() that leads the stack, and the spy below must come first.
test('json() on a Rust-buffered body reads no content-type header', { skip: isExpress || !onUv }, async () => {
  const reads = []
  const app = express()
  app.use((req, res, next) => {
    const header = req._handle.header.bind(req._handle)
    req._handle.header = (name) => {
      reads.push(name)
      return header(name)
    }
    next()
  })
  app.use(express.json())
  app.post('/echo', (req, res) => res.end(JSON.stringify(req.body)))
  const s = await start(app)
  try {
    const r = await post(s.base, '{"a":1}', 'application/json')
    assert.equal(await r.text(), '{"a":1}')
    assert.ok(!reads.includes('content-type'), `read headers: ${reads}`)
  } finally {
    await s.close()
  }
})

test('a request json() consumed reads as not readable; Rust-backed ones build no stream state for it', async () => {
  const seen = {}
  const app = express()
  app.use(express.json())
  app.post('/echo', (req, res) => {
    seen.readable = req.readable
    seen.state = Object.hasOwn(req, '_readableState') && !isExpress ? 'built' : 'none'
    res.end('ok')
  })
  const s = await start(app)
  try {
    await post(s.base, '{"a":1}', 'application/json')
    assert.equal(seen.readable, false)
    if (onUv) assert.equal(seen.state, 'none')
  } finally {
    await s.close()
  }
})

test('json() honors a content-type or content-encoding that JS rewrote on req.headers', async () => {
  for (const [name, value, status] of [
    ['content-type', 'text/plain', 200],
    ['content-encoding', 'gzip', 400],
  ]) {
    const app = express()
    app.use('/api', express.json())
    app.use((req, res, next) => {
      req.headers[name] = value
      next()
    })
    app.post('/other', express.json(), (req, res) => res.json({ body: req.body ?? null }))
    app.use((err, req, res, next) => res.status(err.status).json({ type: err.type }))
    const s = await start(app)
    try {
      const r = await fetch(`${s.base}/other`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"x":1}',
      })
      assert.equal(r.status, status, name)
      if (status === 200) assert.deepEqual(await r.json(), { body: null }, name)
    } finally {
      await s.close()
    }
  }
})

test('json() leaves an unframed request lazy and respects earlier middleware', async () => {
  const app = express()
  app.use((req, _res, next) => {
    if (req.url === '/supplied') req.body = 'existing'
    if (req.url === '/edited') {
      req.headers['content-length'] = '0'
      req.headers['content-type'] = 'application/json'
    }
    next()
  })
  app.use(express.json())
  app.use((req, res) => {
    res.json({
      present: Object.hasOwn(req, 'body'),
      value: req.body ?? null,
      lazy: isExpress || (req._headers === undefined && req._socket === undefined),
    })
  })
  const s = await start(app)
  try {
    const get = async (path) => (await fetch(s.base + path)).json()
    assert.deepEqual(await get('/empty'), { present: true, value: null, lazy: true })
    assert.equal((await get('/supplied')).value, 'existing')
    assert.deepEqual((await get('/edited')).value, {})
  } finally {
    await s.close()
  }
})

test('json() skips a buffered payload when middleware removes its framing', async () => {
  const app = express()
  app.use((req, _res, next) => {
    delete req.headers['content-length']
    delete req.headers['transfer-encoding']
    next()
  })
  app.use(express.json())
  app.post('/echo', (req, res) => res.json({ body: req.body ?? null }))
  const s = await start(app)
  try {
    const response = await post(s.base, '{"x":1}', 'application/json')
    assert.deepEqual(await response.json(), { body: null })
  } finally {
    await s.close()
  }
})

test('json() honors an application headers getter that supplies framing', async () => {
  const app = express()
  Object.defineProperty(app.request, 'headers', {
    get: () => ({ 'content-length': '0', 'content-type': 'application/json' }),
  })
  app.use(express.json())
  app.get('/', (req, res) => res.json(req.body ?? null))
  const s = await start(app)
  try {
    assert.deepEqual(await (await fetch(s.base)).json(), {})
  } finally {
    await s.close()
  }
})
