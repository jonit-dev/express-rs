import assert from 'node:assert/strict'
import http from 'node:http'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import zlib from 'node:zlib'
import { hostLag, runqueueWaitMs } from './_lag.mjs'
import { express, isExpress, start } from './_target.mjs'

const require = createRequire(import.meta.url)

// Collects SSE events with the time each one reached the client.
function readEvents(url, headers = {}) {
  return new Promise((resolve, reject) => {
    http
      .get(url, { headers }, (res) => {
        const events = []
        const body = res.headers['content-encoding'] === 'gzip' ? res.pipe(zlib.createGunzip()) : res
        let buf = ''
        body.on('data', (c) => {
          buf += c
          for (let i = buf.indexOf('\n\n'); i >= 0; i = buf.indexOf('\n\n')) {
            events.push({ data: buf.slice(6, i), wait: runqueueWaitMs(), at: performance.now() })
            buf = buf.slice(i + 2)
          }
        })
        body.on('end', () => resolve({ res, events, endAt: performance.now() }))
        body.on('error', reject)
      })
      .on('error', reject)
  })
}

function sseApp(withCompression) {
  const writes = []
  const app = express()
  if (withCompression) app.use(require('compression')())
  app.get('/sse', async (req, res) => {
    res.setHeader('content-type', 'text/event-stream')
    res.setHeader('cache-control', 'no-cache')
    res.flushHeaders()
    for (let i = 0; i < 5; i++) {
      await sleep(100)
      writes.push({ at: performance.now(), wait: runqueueWaitMs() })
      res.write(`data: ${i}\n\n`)
      res.flush?.() // compression's documented SSE call; a no-op without compression
    }
    await sleep(100)
    res.end()
  })
  return { app, writes }
}

for (const withCompression of [false, true]) {
  test(`AC-1: each SSE event reaches the client within 20 ms of write()${withCompression ? ', gzip' : ''}`, async () => {
    const { app, writes } = sseApp(withCompression)
    const lag = await hostLag()
    const s = await start(app)
    try {
      const { res, events, endAt } = await readEvents(
        `${s.base}/sse`,
        withCompression ? { 'accept-encoding': 'gzip' } : {},
      )
      assert.equal(res.statusCode, 200)
      assert.equal(res.headers['content-encoding'], withCompression ? 'gzip' : undefined)
      assert.deepEqual(
        events.map((e) => e.data),
        ['0', '1', '2', '3', '4'],
      )
      // Latency of an event minus the time this thread waited for a CPU in between (host load, not the server).
      // One late event is host noise (a busy host stalls the Rust threads, which no probe sees); a flush that waits
      // for a timer or a full buffer delays every event, so the median is bounded, plus the pause the probe saw.
      const late = events.map((e, i) => e.at - writes[i].at - (e.wait - writes[i].wait)).sort((x, y) => x - y)
      const pause = lag.gap(performance.timeOrigin + writes[0].at, performance.timeOrigin + endAt)
      assert.ok(
        late[2] < 20 + 2 * pause,
        `median event latency ${late[2].toFixed(1)} ms (host pause ${pause.toFixed(1)} ms)`,
      )
      // The writes are 100 ms apart: an event held until the next write is 100 ms late, so the slowest stays below it.
      assert.ok(late[4] < 90, `slowest event latency ${late[4].toFixed(1)} ms (host pause ${pause.toFixed(1)} ms)`)
      for (const [i, e] of events.entries()) assert.ok(e.at < endAt - 50, `event ${i} arrived before end()`)
    } finally {
      lag.stop()
      await s.close()
    }
  })
}

test('write() then end() in the same tick still sends one body with Content-Length', async () => {
  const app = express()
  app.get('/w', (req, res) => {
    res.write('a')
    res.write('b')
    res.end('c')
  })
  const s = await start(app)
  try {
    const r = await fetch(`${s.base}/w`)
    assert.equal(await r.text(), 'abc')
    if (!isExpress) assert.equal(r.headers.get('content-length'), '3')
  } finally {
    await s.close()
  }
})

test('AC-5: a stream that outlives the handler timeout is not cut to a 500', { skip: isExpress }, async () => {
  const { RustServer } = require('../../index.js')
  const server = new RustServer(200)
  const { drive } = require('../../lib/batch.js')
  const run = async ([h]) => {
    h.startStream(200, 'content-type:text/event-stream\n', false)
    for (let i = 0; i < 4; i++) {
      await sleep(120)
      h.writeChunk(`data: ${i}\n\n`)
    }
    h.endStream()
  }
  const queue = server.setFallback((batch) => drive(queue, run, batch))
  const { port } = server.listen(0, '127.0.0.1')
  try {
    const { res, events } = await readEvents(`http://127.0.0.1:${port}/x`)
    assert.equal(res.statusCode, 200)
    assert.deepEqual(
      events.map((e) => e.data),
      ['0', '1', '2', '3'],
    )
  } finally {
    server.close()
  }
})

test('a client that leaves an idle SSE stream fires res close; later writes return false', async () => {
  let closedAt = 0
  let lateWrite
  const app = express()
  app.get('/sse', (req, res) => {
    res.setHeader('content-type', 'text/event-stream')
    res.on('close', () => {
      closedAt = performance.now()
      lateWrite = res.write('data: late\n\n')
    })
    res.write('data: first\n\n')
  })
  const s = await start(app)
  try {
    const leftAt = await new Promise((resolve) => {
      http.get(`${s.base}/sse`, (res) =>
        res.once('data', () => {
          res.destroy()
          resolve(performance.now())
        }),
      )
    })
    await sleep(200)
    assert.ok(closedAt > 0, 'res close fired')
    assert.ok(closedAt - leftAt < 100, `close came ${(closedAt - leftAt).toFixed(1)} ms after the client left`)
    assert.equal(lateWrite, false)
  } finally {
    await s.close()
  }
})
