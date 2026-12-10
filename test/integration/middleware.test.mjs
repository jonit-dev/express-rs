import { test } from 'node:test'
import assert from 'node:assert/strict'
import { express, start } from './_target.mjs'

test("AC-2: next('route') skips to the next route; a responding middleware stops the chain", async () => {
  const app = express()
  const seen = []
  app.use((req, res, next) => {
    seen.push('mw')
    next()
  })
  app.get(
    '/r',
    (req, res, next) => (req.query.skip ? next('route') : next()),
    (req, res) => res.send('first'),
  )
  app.get('/r', (req, res) => res.send('second'))
  app.use('/stop', (req, res) => res.status(403).send('stopped'))
  app.get('/stop', () => seen.push('never'))
  const s = await start(app)
  try {
    assert.equal(await (await fetch(`${s.base}/r`)).text(), 'first')
    assert.equal(await (await fetch(`${s.base}/r?skip=1`)).text(), 'second')
    const r = await fetch(`${s.base}/stop`)
    assert.equal(r.status, 403)
    assert.equal(await r.text(), 'stopped')
    assert.deepEqual(seen, ['mw', 'mw', 'mw'])
  } finally {
    await s.close()
  }
})
