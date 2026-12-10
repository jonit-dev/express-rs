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
