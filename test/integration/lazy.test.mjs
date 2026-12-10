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
