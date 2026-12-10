// RX-07 gate findings (agy, 2026-12-09). Each case runs on express@5.3.0 too: Node decides.
import assert from 'node:assert/strict'
import http from 'node:http'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { express, start } from './_target.mjs'

// Sends a request, destroys the client after `ms`, and ignores the socket error.
function abortAfter(url, ms, { method = 'GET', body, contentLength } = {}) {
  const headers = { 'content-type': 'application/json' }
  if (contentLength !== undefined) headers['content-length'] = contentLength
  const req = http.request(url, { method, headers })
  req.on('error', () => {})
  if (body) req.write(body)
  if (contentLength === undefined && method === 'GET') req.end()
  setTimeout(() => req.destroy(), ms)
}

test('#1: res.end() after an unwatched disconnect emits no finish', async () => {
  const seen = []
  let finished
  const app = express()
  app.get('/m', async (req, res) => {
    res.on('finish', () => seen.push('finish')) // metrics style: no close listener
    await sleep(300)
    res.json({ ok: true })
    await sleep(50)
    finished = res.writableFinished
  })
  const s = await start(app)
  try {
    abortAfter(`${s.base}/m`, 100)
    await sleep(600)
    assert.deepEqual(seen, [])
    assert.equal(finished, false)
  } finally {
    await s.close()
  }
})

test('#2: a disconnect after express.json() read the body is not an abort of req', async () => {
  let log
  const app = express()
  app.use(express.json())
  app.post('/j', async (req, res) => {
    log = { aborted: false, body: req.body }
    req.on('aborted', () => {
      log.aborted = true
    })
    res.on('close', () => {
      log.reqAborted = req.aborted
    })
    await sleep(300)
    res.json({})
  })
  const s = await start(app)
  try {
    const body = JSON.stringify({ a: 1 })
    abortAfter(`${s.base}/j`, 100, { method: 'POST', body, contentLength: Buffer.byteLength(body) })
    await sleep(600)
    assert.deepEqual(log, { aborted: false, body: { a: 1 }, reqAborted: false })
  } finally {
    await s.close()
  }
})

test('#3: after a disconnect a new req.socket reads as destroyed (res.writable stays true, as Node 24)', async () => {
  let flags
  const app = express()
  app.get('/w', async (req, res) => {
    res.on('close', () => {
      flags = { writable: res.writable, socketDestroyed: req.socket.destroyed, socketWritable: req.socket.writable }
    })
    await sleep(500)
    res.end()
  })
  const s = await start(app)
  try {
    abortAfter(`${s.base}/w`, 100)
    await sleep(700)
    assert.deepEqual(flags, { writable: true, socketDestroyed: true, socketWritable: false })
  } finally {
    await s.close()
  }
})

test('#4: inside req aborted, req.destroyed is true and res.end() sends nothing', async () => {
  const log = {}
  const app = express()
  app.get('/a', async (req, res) => {
    req.on('aborted', () => {
      log.destroyedInAborted = req.destroyed
      res.end('x')
    })
    res.on('finish', () => {
      log.finish = true
    })
    await sleep(500)
  })
  const s = await start(app)
  try {
    abortAfter(`${s.base}/a`, 100)
    await sleep(700)
    assert.deepEqual(log, { destroyedInAborted: true })
  } finally {
    await s.close()
  }
})

test('#5: a client that leaves mid-upload before the handler reads fires res close', async () => {
  let closedAt = 0
  const app = express()
  app.post('/u', async (req, res) => {
    res.on('close', () => {
      closedAt = performance.now()
    })
    await sleep(800) // auth / quota check before the body is read
    req.resume()
  })
  const s = await start(app)
  try {
    abortAfter(`${s.base}/u`, 100, { method: 'POST', body: 'x'.repeat(1000), contentLength: 100000 })
    const leftAt = performance.now() + 100
    await sleep(1200)
    assert.ok(closedAt > 0, 'res close fired')
    assert.ok(closedAt - leftAt < 300, `close came ${(closedAt - leftAt).toFixed(0)} ms after the client left`)
  } finally {
    await s.close()
  }
})
