import assert from 'node:assert/strict'
import { test } from 'node:test'
import { express, start } from './_target.mjs'

test('AC-3: sync throw, rejected promise and next(err) reach the error handler', async () => {
  const app = express()
  app.get('/throw', () => {
    throw new Error('sync')
  })
  app.get('/reject', async () => {
    throw new Error('async')
  })
  app.get('/next', (req, res, next) => next(new Error('next')))
  app.use((err, req, res, next) => res.status(418).json({ msg: err.message }))
  const s = await start(app)
  try {
    for (const [path, msg] of [
      ['/throw', 'sync'],
      ['/reject', 'async'],
      ['/next', 'next'],
    ]) {
      const r = await fetch(s.base + path)
      assert.equal(r.status, 418, path)
      assert.deepEqual(await r.json(), { msg }, path)
    }
  } finally {
    await s.close()
  }
})

test('AC-3: with no error handler the response is 500', async () => {
  const app = express()
  app.set('env', 'production')
  app.get('/throw', () => {
    throw new Error('sync')
  })
  const s = await start(app)
  try {
    const r = await fetch(`${s.base}/throw`)
    assert.equal(r.status, 500)
    assert.match(await r.text(), /<pre>Internal Server Error<\/pre>/)
  } finally {
    await s.close()
  }
})

test("AC-4: an unmatched path returns Express 5's default 404", async () => {
  const app = express()
  const s = await start(app)
  try {
    const r = await fetch(`${s.base}/nope`)
    assert.equal(r.status, 404)
    assert.equal(r.headers.get('content-security-policy'), "default-src 'none'")
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(r.headers.get('content-type'), 'text/html; charset=utf-8')
    assert.match(await r.text(), /<pre>Cannot GET \/nope<\/pre>/)
  } finally {
    await s.close()
  }
})
