import assert from 'node:assert/strict'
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
