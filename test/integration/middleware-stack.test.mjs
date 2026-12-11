import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import cookieParser from 'cookie-parser'
import cors from 'cors'
import helmet from 'helmet'
import morgan from 'morgan'
import { express, isExpress, start } from './_target.mjs'

const fixture = new URL('../native/fixtures/public/hello.txt', import.meta.url)

function service(logs) {
  const app = express()
  const context = new AsyncLocalStorage()
  app.use(isExpress ? helmet() : express.helmet())
  app.use(isExpress ? cors() : express.cors())
  app.use(cookieParser())
  app.use(morgan('combined', { stream: { write: (line) => logs.push(line) } }))
  app.use(express.json({ limit: 256 }))
  app.use((req, _res, next) => context.run(req.get('x-trace'), next))
  app.post('/teams/:team', async (req, res) => {
    if (!req.cookies.sid) return res.sendStatus(401)
    const greeting = await readFile(fixture, 'utf8')
    if (req.body.fail) throw new Error('unavailable')
    res.status(201).json({
      team: req.params.team,
      user: req.cookies.sid,
      trace: context.getStore(),
      amount: req.body.qty * 3,
      greeting,
    })
  })
  app.use((err, _req, res, _next) => res.status(err.status || 503).json({ error: err.type || err.message }))
  return app
}

test('middleware preserves per-request state and logs each success and error once', async () => {
  const logs = []
  const s = await start(service(logs))
  try {
    const greeting = await readFile(fixture, 'utf8')
    const cases = [
      [201, null],
      [400, 'entity.parse.failed'],
      [413, 'entity.too.large'],
      [503, 'unavailable'],
      [401, null],
    ]
    const requests = Array.from({ length: 20 }, async (_, i) => {
      const [status, error] = cases[i % cases.length]
      const path = `/teams/demo%20${i}`
      const body = JSON.stringify({ qty: i, fail: status === 503, note: status === 413 ? 'x'.repeat(300) : '' })
      const r = await fetch(s.base + path, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-trace': `request-${i}`,
          origin: 'https://example.com',
          cookie: status === 401 ? 'guest=1' : `sid=user${i}`,
        },
        body: status === 400 ? '{' : body,
      })
      assert.equal(r.status, status)
      assert.equal(r.headers.get('access-control-allow-origin'), '*')
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff')
      if (error) assert.deepEqual(await r.json(), { error })
      else if (status === 401) assert.equal(await r.text(), 'Unauthorized')
      else
        assert.deepEqual(await r.json(), {
          team: `demo ${i}`,
          user: `user${i}`,
          trace: `request-${i}`,
          amount: i * 3,
          greeting,
        })
      return `POST ${path} HTTP/1.1" ${status} `
    })
    const expected = await Promise.all(requests)
    await nextTurn()
    assert.equal(logs.length, expected.length)
    for (const entry of expected)
      assert.ok(
        logs.some((line) => line.includes(entry)),
        entry,
      )
  } finally {
    await s.close()
  }
})
