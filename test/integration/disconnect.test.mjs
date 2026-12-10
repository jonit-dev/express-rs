// RX-07: a client that disconnects mid-request. Event order and flags must match Node http
// (TARGET=express runs the same file on express@5.3.0).
import assert from 'node:assert/strict'
import http from 'node:http'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { express, isExpress, start } from './_target.mjs'

// Records req/res events with a timestamp, and the flags at res 'close'.
function recorder(req, res) {
  const log = { events: [], flags: null }
  const mark = (name) => log.events.push({ name, t: performance.now() })
  req.on('aborted', () => mark('req aborted'))
  req.on('close', () => mark('req close'))
  res.on('close', () => {
    mark('res close')
    log.flags = { writableFinished: res.writableFinished, reqDestroyed: req.destroyed, reqAborted: req.aborted }
  })
  return log
}

test('AC-1/AC-2: an abort while the handler awaits emits res close fast, with Node flags', async () => {
  const app = express()
  let log
  let wrote
  app.get('/slow', async (req, res) => {
    log = recorder(req, res)
    await sleep(500)
    wrote = res.write('late')
    res.end()
  })
  const s = await start(app)
  try {
    const client = http.get(`${s.base}/slow`)
    client.on('error', () => {})
    await sleep(100)
    const abortedAt = performance.now()
    client.destroy()
    await sleep(700)
    const close = log.events.find((e) => e.name === 'res close')
    assert.ok(close, `res close fired: ${JSON.stringify(log.events.map((e) => e.name))}`)
    assert.ok(close.t - abortedAt < 50, `res close ${Math.round(close.t - abortedAt)} ms after the abort`)
    // Node 24 marks a GET aborted too, and emits res close before req close.
    assert.deepEqual(
      log.events.map((e) => e.name),
      ['req aborted', 'res close', 'req close'],
    )
    assert.deepEqual(log.flags, { writableFinished: false, reqDestroyed: true, reqAborted: true })
    assert.equal(wrote, false, 'res.write after a disconnect returns false')
  } finally {
    await s.close()
  }
})

test('AC-3: an abort mid-upload: req aborted, res close, req close; the body stream errors with ECONNRESET', async () => {
  const app = express()
  let log
  let bodyError
  app.post('/up', (req, res) => {
    log = recorder(req, res)
    req.on('error', (e) => {
      bodyError = e.code
    })
    req.resume()
  })
  const s = await start(app)
  try {
    const client = http.request(`${s.base}/up`, { method: 'POST', headers: { 'content-length': '100000' } })
    client.on('error', () => {})
    client.write('x'.repeat(1000))
    await sleep(100)
    client.destroy()
    await sleep(200)
    assert.deepEqual(
      log.events.map((e) => e.name),
      ['req aborted', 'res close', 'req close'],
    )
    assert.equal(bodyError, 'ECONNRESET')
    assert.deepEqual(log.flags, { writableFinished: false, reqDestroyed: true, reqAborted: true })
  } finally {
    await s.close()
  }
})

test('AC-5: 10k requests with random client aborts leave 0 live request handles', { skip: isExpress }, async () => {
  const v8 = await import('node:v8')
  const vm = await import('node:vm')
  v8.setFlagsFromString('--expose-gc')
  const gc = vm.runInNewContext('gc')
  const { liveRequestCount } = createRequire(import.meta.url)('../../index.js')
  const app = express()
  app.get('/r/:n', async (req, res) => {
    if (req.params.n % 2) res.on('close', () => {})
    await sleep(req.params.n % 20)
    res.json({ n: req.params.n })
  })
  const s = await start(app)
  try {
    let ok = 0
    for (let batch = 0; batch < 100; batch++) {
      await Promise.all(
        Array.from({ length: 100 }, async (_, i) => {
          const n = batch * 100 + i
          const ac = new AbortController()
          if (n % 3 === 0) setTimeout(() => ac.abort(), n % 15)
          try {
            await (await fetch(`${s.base}/r/${n}`, { signal: ac.signal })).json()
            ok++
          } catch {}
        }),
      )
    }
    assert.ok(ok > 5000, `${ok} requests completed`)
    let live = -1
    for (let i = 0; i < 50 && live !== 0; i++) {
      gc()
      await sleep(20)
      live = liveRequestCount()
    }
    assert.equal(live, 0)
  } finally {
    await s.close()
  }
})
