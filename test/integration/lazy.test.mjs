import assert from 'node:assert/strict'
import http from 'node:http'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { express, isExpress, start } from './_target.mjs'

test('AC-5: a route that never reads headers materializes no headers across the FFI', {
  skip: isExpress && 'express-rs only',
}, async () => {
  const { headerFfiCalls } = createRequire(import.meta.url)('../../index.js')
  const app = express()
  app.get('/plain', (req, res) => res.json({ id: Number(req.query.id) }))
  app.get('/all', (req, res) => res.json(Object.keys(req.headers).length > 0))
  const s = await start(app)
  try {
    const before = headerFfiCalls()
    for (let i = 0; i < 20; i++) await (await fetch(`${s.base}/plain?id=${i}`)).json()
    assert.equal(headerFfiCalls() - before, 0)
    assert.equal(await (await fetch(`${s.base}/all`)).json(), true)
    assert.equal(headerFfiCalls() - before, 1, 'the counter sees a full materialization')
  } finally {
    await s.close()
  }
})

// RX-27: Rust sends a bloom of the request's header names with the dispatch. A name that is not in it needs no FFI call.
test('RX-27: an absent header costs no FFI call, and a present header is never missed', {
  skip: isExpress && 'express-rs only',
}, async () => {
  const { Request, headerFfiCalls } = createRequire(import.meta.url)('../../index.js')
  const original = Request.prototype.header
  let calls = 0
  Request.prototype.header = function header(name) {
    calls++
    return original.call(this, name)
  }
  const names = Array.from({ length: 60 }, (_, i) => `x-probe-${i}`)
  const app = express()
  app.get('/absent', (req, res) =>
    res.json([req.headers['if-none-match'], req.get('origin'), req.headers.cookie, 'set-cookie' in req.headers]),
  )
  app.get('/probe', (req, res) => res.json(names.map((n) => req.headers[n])))
  const s = await start(app)
  try {
    const before = headerFfiCalls()
    const none = await fetch(`${s.base}/absent`)
    assert.deepEqual(await none.json(), [null, null, null, false])
    assert.equal(headerFfiCalls(), before, 'an absent set-cookie needs no full header list')
    assert.equal(calls, 0, 'absent headers cross the FFI zero times')
    // The bloom has false positives (a call that finds nothing) but no false negatives.
    const sent = Object.fromEntries(names.map((n, i) => [n, `v${i}`]))
    const some = await fetch(`${s.base}/probe`, { headers: sent })
    assert.deepEqual(
      await some.json(),
      names.map((n) => sent[n]),
    )
    assert.ok(calls >= names.length, 'every present header is read (a full bloom adds false positives)')
    calls = 0
    await (await fetch(`${s.base}/absent`, { headers: { origin: 'https://a.example' } })).json()
    assert.equal(calls, 1, 'only the one present header crosses the FFI')
  } finally {
    Request.prototype.header = original
    await s.close()
  }
})

test('RX-07 AC-4: 10k requests with no close listener create 0 abort subscriptions', { skip: isExpress }, async () => {
  const { abortWatchCount } = createRequire(import.meta.url)('../../index.js')
  const app = express()
  app.get('/j/:n', (req, res) => res.json({ n: req.params.n }))
  app.get('/watched', (req, res) => {
    res.on('close', () => {})
    req.on('close', () => {})
    res.send('w')
  })
  const s = await start(app)
  try {
    const before = abortWatchCount()
    for (let batch = 0; batch < 100; batch++) {
      await Promise.all(
        Array.from({ length: 100 }, async (_, i) => (await fetch(`${s.base}/j/${batch * 100 + i}`)).json()),
      )
    }
    assert.equal(abortWatchCount() - before, 0)
    await (await fetch(`${s.base}/watched`)).text()
    assert.equal(abortWatchCount() - before, 1, 'two listeners on one request subscribe once')
  } finally {
    await s.close()
  }
})

// RX-20 AC-3: no stream state for a request that never streams.
test('RX-20 AC-3: a route that never reads the body or streams the reply creates no Readable or Writable state', {
  skip: isExpress,
}, async () => {
  const seen = []
  const app = express()
  app.get('/j', (req, res) => {
    res.json({ ok: true })
    seen.push(Object.hasOwn(req, '_readableState'), '_writableState' in res)
    setImmediate(() => seen.push(Object.hasOwn(req, '_readableState'), '_writableState' in res))
  })
  app.post('/b', express.json({ limit: '1mb' }), (req, res) => res.json(req.body))
  const s = await start(app)
  try {
    assert.deepEqual(await (await fetch(`${s.base}/j`)).json(), { ok: true })
    await new Promise((r) => setTimeout(r, 20))
    assert.deepEqual(seen, [false, false, false, false])
    const big = { pad: 'x'.repeat(200_000) } // past the Rust-buffered size: streamed through Readable
    assert.deepEqual(
      await (
        await fetch(`${s.base}/b`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(big),
        })
      ).json(),
      big,
    )
  } finally {
    await s.close()
  }
})

// agy RX-20 gate: a Readable read on the prototype must not leave one shared stream state there.
test('reading a Readable property on app.request does not share stream state between requests', {
  timeout: 10_000,
}, async () => {
  const app = express()
  void app.request.readable
  void IncomingProto(app).destroyed
  app.post('/echo', (req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => res.send(Buffer.concat(chunks).toString()))
  })
  const s = await start(app)
  try {
    const big = (tag) => tag.repeat(100_000) // past the Rust-buffered size: streamed through Readable
    const [a, b] = await Promise.all(
      ['A', 'B'].map(async (t) => (await fetch(`${s.base}/echo`, { method: 'POST', body: big(t) })).text()),
    )
    assert.equal(a, big('A'))
    assert.equal(b, big('B'))
  } finally {
    await s.close()
  }
})

function IncomingProto(app) {
  return Object.getPrototypeOf(app.request)
}

// node:http, not fetch: fetch turns a 304 into the cached 200.
const status = (base, headers) =>
  new Promise((resolve, reject) =>
    http
      .get(base, { headers }, (res) => {
        res.resume()
        res.on('end', () => resolve({ code: res.statusCode, etag: res.headers.etag }))
      })
      .on('error', reject),
  )

// RX-30: with no validator header on the request, res.json() on a GET reads no request header across the FFI.
test('a GET reply without if-none-match or if-modified-since reads no header', { skip: isExpress }, async () => {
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
  app.get('/j', (req, res) => res.json({ ok: true }))
  const s = await start(app)
  try {
    const plain = await status(`${s.base}/j`)
    assert.equal(plain.code, 200)
    assert.deepEqual(reads, [])
    const match = await status(`${s.base}/j`, { 'if-none-match': plain.etag })
    assert.equal(match.code, 304)
    assert.ok(reads.includes('if-none-match'), 'a request with a validator still reads it')
    const other = await status(`${s.base}/j`, { 'if-none-match': '"x"' })
    assert.equal(other.code, 200)
  } finally {
    await s.close()
  }
})
