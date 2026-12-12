// RX-06 AC-3: no request sees another request's data. 1,000 concurrent requests each carry a unique secret in
// header, query and body. Every handler keeps `req` and `res` and reads them again after `end`: at `finish` and
// 20 ms later, when other requests have run. Each header name is first read after `end`, so the read crosses the FFI
// to the Rust request then (a read served from a JS cache would prove nothing). Each read returns the request's
// own value (or throws): never another request's. Runs on both targets.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { express, start } from '../integration/_target.mjs'

const N = 1000

test('AC-3: reads after end return the request own secret', async () => {
  const app = express()
  const late = []
  app.post('/leak', express.json(), (req, res) => {
    const own = req.query.s
    res.locals.own = own
    res.setHeader('x-own', own)
    late.push(
      new Promise((resolve) => {
        res.on('finish', () => {
          const readRes = () => `${res.locals.own}|${res.getHeader('x-own')}`
          const atFinish = [req.headers['x-secret'], req.url, req.body.s, readRes()]
          setTimeout(() => {
            const timer = [req.get('x-late'), req.rawHeaders.join(','), req.query.s, readRes()]
            resolve({ own, atFinish, timer })
          }, 20)
        })
      }),
    )
    res.json({ own })
  })
  const s = await start(app)
  try {
    await Promise.all(
      Array.from({ length: N }, async (_, i) => {
        const secret = `s${i}`
        const r = await fetch(`${s.base}/leak?s=${secret}`, {
          method: 'POST',
          headers: { 'x-secret': secret, 'x-late': `late-${secret}`, 'content-type': 'application/json' },
          body: JSON.stringify({ s: secret }),
        })
        assert.equal((await r.json()).own, secret)
      }),
    )
    for (const { own, atFinish, timer } of await Promise.all(late)) {
      assert.deepEqual(atFinish, [own, `/leak?s=${own}`, own, `${own}|${own}`])
      assert.equal(timer[0], `late-${own}`)
      assert.ok(timer[1].includes(`x-secret,${own}`), 'rawHeaders holds the own secret')
      assert.equal(timer[1].split(',').filter((v) => /^s\d+$/.test(v)).length, 1, 'and no other secret')
      assert.deepEqual(timer.slice(2), [own, `${own}|${own}`])
    }
  } finally {
    await s.close()
  }
})
