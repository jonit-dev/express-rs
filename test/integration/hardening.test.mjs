// Regression tests for the agy RX-02 gate findings. Each runs on both targets.

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import http from 'node:http'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { rawGet } from '../native/_helpers.mjs'
import { express, isExpress, start } from './_target.mjs'

function request(base, path, { method = 'GET', body, agent } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(base + path, { method, agent, timeout: 3000 }, (res) => {
      let text = ''
      res.on('data', (d) => (text += d))
      res.on('end', () => resolve({ status: res.statusCode, text }))
      res.on('error', reject)
      res.on('aborted', () => reject(new Error('response aborted')))
    })
    req.on('timeout', () => req.destroy(new Error('client timeout')))
    req.on('error', reject)
    req.end(body)
  })
}

test('1: an unread request body does not hang the next keep-alive request', async () => {
  const app = express()
  app.post('/ignore', (req, res) => res.status(401).send('no'))
  app.get('/ok', (req, res) => res.send('ok'))
  const s = await start(app)
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
  try {
    const first = await request(s.base, '/ignore', { method: 'POST', body: Buffer.alloc(512 * 1024, 97), agent })
    assert.equal(first.status, 401)
    const second = await request(s.base, '/ok', { agent })
    assert.equal(second.text, 'ok')
  } finally {
    agent.destroy()
    await s.close()
  }
})

test('2: a header value mutated after setHeader cannot inject headers', async () => {
  const app = express()
  app.get('/', (req, res) => {
    const a = ['safe']
    res.setHeader('X-Test', a)
    a.push('x\nSet-Cookie: evil=1')
    res.send('ok')
  })
  const s = await start(app)
  try {
    const r = await fetch(`${s.base}/`).catch(() => null)
    assert.ok(r === null || r.headers.get('set-cookie') === null, 'injected Set-Cookie reached the client')
  } finally {
    await s.close()
  }
})

test('3: socket.destroy() after headersSent ends the response at once', async () => {
  const app = express()
  app.get('/', (req, res, next) => {
    res.write('partial')
    next(new Error('late'))
  })
  const s = await start(app)
  try {
    const t0 = Date.now()
    await assert.rejects(request(s.base, '/'), (err) => err.message !== 'client timeout')
    assert.ok(Date.now() - t0 < 2000)
  } finally {
    await s.close()
  }
})

test('4: prototype-named and set-cookie request headers behave like Node', async () => {
  const app = express()
  app.get('/', (req, res) => {
    const before = [req.headers.constructor, 'set-cookie' in req.headers]
    Object.keys(req.headers)
    res.json([...before, req.headers.constructor])
  })
  const s = await start(app)
  try {
    const r = await rawGet(s.base, '/', { constructor: 'my-val', 'Set-Cookie': 'a=1' })
    assert.deepEqual(JSON.parse(r.text.slice(r.text.indexOf('\r\n\r\n') + 4)), ['my-val', true, 'my-val'])
  } finally {
    await s.close()
  }
})

test('5b: server.unref() lets the process exit', async () => {
  const entry = isExpress ? 'express' : fileURLToPath(new URL('../../lib/express.js', import.meta.url))
  const script = `const s = require(${JSON.stringify(entry)})().listen(0, () => s.unref())`
  const t0 = Date.now()
  await promisify(execFile)(process.execPath, ['-e', script], {
    timeout: 5000,
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
  })
  assert.ok(Date.now() - t0 < 4000)
})

test('5c: close(cb) fires only after in-flight requests finish', async () => {
  const app = express()
  app.get('/slow', (req, res) => setTimeout(() => res.send('done'), 400))
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s))
  })
  const base = `http://127.0.0.1:${server.address().port}`
  let finishedAt = 0
  const pending = request(base, '/slow').then((r) => {
    finishedAt = Date.now()
    return r
  })
  await new Promise((r) => setTimeout(r, 100))
  const closedAt = await new Promise((r) => server.close(() => r(Date.now())))
  const res = await pending
  assert.equal(res.text, 'done')
  assert.ok(closedAt >= finishedAt, `close cb ${closedAt - finishedAt} ms before the request finished`)
})
