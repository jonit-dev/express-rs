// RX-16: HTTP/1.1 zero-buffer stream handoff correctness (Tokio, uv, and TARGET=express).
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import net from 'node:net'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import v8 from 'node:v8'
import vm from 'node:vm'
import { express, isExpress, onUv } from './_target.mjs'

const require = createRequire(import.meta.url)
const compression = isExpress ? require('compression') : express.compression

function exposeGc() {
  v8.setFlagsFromString('--expose-gc')
  return vm.runInNewContext('gc')
}

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server))
  })
}

function connect(port) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => resolve(sock))
    sock.on('error', reject)
  })
}

function readUntil(sock, pred, timeoutMs = 3000) {
  let buf = ''
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error(`timeout reading; got ${buf.length} bytes: ${JSON.stringify(buf.slice(-160))}`))
    }, timeoutMs)
    const onData = (chunk) => {
      buf += chunk.toString('latin1')
      if (pred(buf)) {
        cleanup()
        resolve(buf)
      }
    }
    const onEnd = () => {
      cleanup()
      resolve(buf)
    }
    const cleanup = () => {
      clearTimeout(timer)
      sock.off('data', onData)
      sock.off('end', onEnd)
      sock.off('error', reject)
    }
    sock.on('data', onData)
    sock.on('end', onEnd)
    sock.on('error', reject)
  })
}

test('1: keep-alive reuse after SSE res.end() serves subsequent request on same socket', async () => {
  const app = express()
  let sseRes
  app.get('/sse', (req, res) => {
    res.setHeader('content-type', 'text/event-stream')
    res.flushHeaders()
    res.write(': open\n\n')
    sseRes = res
  })
  app.get('/after', (req, res) => res.send('ok'))
  const s = await listen(app)
  try {
    const sock = await connect(s.address().port)
    const endSeen = readUntil(sock, (b) => b.includes('0\r\n\r\n'))
    sock.write('GET /sse HTTP/1.1\r\nhost: x\r\n\r\n')
    await sleep(40)
    sseRes.end()
    const first = await endSeen
    assert.ok(first.includes(': open\n\n'), first)

    const nextSeen = readUntil(sock, (b) => b.includes('\r\n\r\nok') || b.includes('2\r\nok'))
    sock.write('GET /after HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n')
    const second = await nextSeen
    assert.ok(second.startsWith('HTTP/1.1 200'), second)
    assert.ok(second.includes('ok'), second)
    sock.destroy()
  } finally {
    await new Promise((r) => s.close(r))
  }
})

test('2: pipelined request sent while SSE stream is open arrives intact after res.end()', async () => {
  const app = express()
  let sseRes
  app.get('/sse', (req, res) => {
    res.setHeader('content-type', 'text/event-stream')
    res.flushHeaders()
    res.write(': open\n\n')
    sseRes = res
  })
  app.get('/after', (req, res) => res.send('piped-ok'))
  const s = await listen(app)
  try {
    const sock = await connect(s.address().port)
    const openSeen = readUntil(sock, (b) => b.includes(': open\n\n'))
    sock.write('GET /sse HTTP/1.1\r\nhost: x\r\n\r\n')
    await openSeen

    const doneSeen = readUntil(sock, (b) => b.includes('piped-ok'))
    sock.write('GET /after HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n')
    await sleep(40)
    sseRes.end()
    const rest = await doneSeen
    assert.ok(rest.includes('0\r\n\r\n'), rest)
    assert.ok(rest.includes('piped-ok'), rest)
    sock.destroy()
  } finally {
    await new Promise((r) => s.close(r))
  }
})

test('3: client FIN and destroy while SSE is idle fire res close fast and later write returns false', async () => {
  for (const mode of ['end', 'destroy']) {
    const app = express()
    let closedAt = 0
    let lateWrote = null
    let sseRes
    app.get('/sse', (req, res) => {
      res.setHeader('content-type', 'text/event-stream')
      res.flushHeaders()
      res.write(': open\n\n')
      sseRes = res
      res.on('close', () => {
        closedAt = performance.now()
      })
    })
    const s = await listen(app)
    try {
      const sock = await connect(s.address().port)
      const openSeen = readUntil(sock, (b) => b.includes(': open\n\n'))
      sock.write('GET /sse HTTP/1.1\r\nhost: x\r\n\r\n')
      await openSeen
      const dropAt = performance.now()
      if (mode === 'end') sock.end()
      else sock.destroy()
      await sleep(200)
      assert.ok(closedAt > 0, `${mode}: res close did not fire`)
      assert.ok(closedAt - dropAt < 200, `${mode}: close took ${Math.round(closedAt - dropAt)} ms`)
      lateWrote = sseRes.write('after-close\n\n')
      assert.equal(lateWrote, false, `${mode}: write after close must return false`)
    } finally {
      await new Promise((r) => s.close(r))
    }
  }
})

test('4: req.socket.destroy() mid-stream drops socket without chunked 0\\r\\n\\r\\n terminator', async () => {
  const app = express()
  let sseRes
  app.get('/sse', (req, res) => {
    res.setHeader('content-type', 'text/event-stream')
    res.flushHeaders()
    res.write(': open\n\n')
    sseRes = res
    setTimeout(() => req.socket.destroy(), 30)
  })
  const s = await listen(app)
  try {
    const sock = await connect(s.address().port)
    let raw = ''
    let closed = false
    await new Promise((resolve) => {
      sock.on('data', (c) => {
        raw += c.toString('latin1')
      })
      sock.on('error', () => {})
      sock.on('close', () => {
        closed = true
        resolve()
      })
      sock.write('GET /sse HTTP/1.1\r\nhost: x\r\n\r\n')
    })
    assert.equal(closed, true)
    assert.ok(raw.includes(': open\n\n'), raw)
    assert.equal(raw.includes('0\r\n\r\n'), false, 'aborted stream must not send chunked terminator')
    sseRes.end()
  } finally {
    await new Promise((r) => s.close(r))
  }
})

test('5: server.close() drains active SSE stream cleanly; closeAllConnections() cuts it at once', async () => {
  const app = express()
  let sseRes
  app.get('/sse', (req, res) => {
    res.setHeader('content-type', 'text/event-stream')
    res.flushHeaders()
    res.write(': open\n\n')
    sseRes = res
  })
  const s1 = await listen(app)
  let drained = false
  try {
    const sock = await connect(s1.address().port)
    const openSeen = readUntil(sock, (b) => b.includes(': open\n\n'))
    sock.write('GET /sse HTTP/1.1\r\nhost: x\r\n\r\n')
    await openSeen

    let closed = false
    const closePromise = new Promise((r) => {
      s1.close(() => {
        drained = true
        r()
      })
    })
    sock.on('close', () => {
      closed = true
    })
    await sleep(60)
    assert.equal(drained, false, 'server.close must wait for active SSE stream')
    sseRes.write(': bye\n\n')
    sseRes.end()
    await closePromise
    assert.equal(drained, true)
    await sleep(50)
    assert.equal(closed, true, 'drained SSE socket closes when keep-alive is disabled')
  } finally {
    await sleep(10)
  }

  const s2 = await listen(app)
  const sock2 = await connect(s2.address().port)
  const openSeen2 = readUntil(sock2, (b) => b.includes(': open\n\n'))
  sock2.write('GET /sse HTTP/1.1\r\nhost: x\r\n\r\n')
  await openSeen2
  const forcedClose = new Promise((r) => sock2.on('close', r))
  sock2.on('error', () => {})
  const srvClosed = new Promise((r) => s2.close(r))
  s2.closeAllConnections()
  await Promise.all([forcedClose, srvClosed])
})

test('6: backpressure without Content-Length (>1 MiB) triggers false, drain, and intact SHA-256', async () => {
  const app = express()
  const payload = crypto.randomBytes(1.5 * 1024 * 1024)
  const expected = crypto.createHash('sha256').update(payload).digest('hex')
  let sawFalse = false
  let sawDrain = false
  app.get('/big-sse', (req, res) => {
    res.setHeader('content-type', 'application/octet-stream')
    res.flushHeaders()
    let off = 0
    const pump = () => {
      while (off < payload.length) {
        // Two small writes can drain between calls. Reach the threshold once, then pump smaller chunks.
        const size = off === 0 ? res.writableHighWaterMark : 32 * 1024
        const end = Math.min(off + size, payload.length)
        const ok = res.write(payload.subarray(off, end))
        off = end
        if (!ok) {
          sawFalse = true
          res.once('drain', pump)
          return
        }
      }
      res.end()
    }
    res.on('drain', () => {
      sawDrain = true
    })
    pump()
  })
  const s = await listen(app)
  try {
    const res = await fetch(`http://127.0.0.1:${s.address().port}/big-sse`)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-length'), null)
    const reader = res.body.getReader()
    await sleep(80)
    const hash = crypto.createHash('sha256')
    let total = 0
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      total += value.length
      hash.update(value)
    }
    assert.equal(total, payload.length)
    assert.equal(hash.digest('hex'), expected)
    assert.equal(sawFalse, true, 'expected backpressure write() === false')
    assert.equal(sawDrain, true, 'expected drain event')
  } finally {
    await new Promise((r) => s.close(r))
  }
})

function sendPausedBurst(res, chunk, onBackpressure, watchClose = true) {
  let active = true
  let signaled = false
  if (watchClose) {
    res.on('close', () => {
      active = false
    })
  }
  const pump = () => {
    while (active && res.write(chunk)) {}
    if (!active) return
    if (!signaled) {
      signaled = true
      onBackpressure?.()
    }
    res.once('drain', pump)
  }
  pump()
  return () => {
    active = false
  }
}

test('7: client upload flood onto idle SSE stays memory-bounded and keeps subsequent requests working', async () => {
  const app = express()
  let sseRes
  app.get('/sse', (req, res) => {
    res.setHeader('content-type', 'text/event-stream')
    res.flushHeaders()
    res.write(': open\n\n')
    sseRes = res
  })
  app.get('/after', (req, res) => res.send('ok'))
  const s = await listen(app)
  let sock
  try {
    sock = await connect(s.address().port)
    const openSeen = readUntil(sock, (b) => b.includes(': open\n\n'))
    sock.write('GET /sse HTTP/1.1\r\nhost: x\r\n\r\n')
    await openSeen

    const rssBefore = process.memoryUsage().rss
    const flood = Buffer.alloc(64 * 1024, 'A')
    for (let i = 0; i < 64; i++) sock.write(flood)
    await sleep(60)
    const rssDelta = process.memoryUsage().rss - rssBefore
    assert.ok(rssDelta < 16 * 1024 * 1024, `expected bounded flood RSS, grew ${(rssDelta / 1048576).toFixed(1)} MiB`)
    sock.destroy()
    sseRes.end()

    const after = await fetch(`http://127.0.0.1:${s.address().port}/after`)
    assert.equal(after.status, 200)
    assert.equal(await after.text(), 'ok')
  } finally {
    sock?.destroy()
    s.closeAllConnections?.()
    await new Promise((r) => s.close(r))
  }
})

test('8: consecutive pipelined SSE handoffs after 9 KiB warmup preserve trailing requests in exact order', async () => {
  const app = express()
  const streams = new Map()
  app.get('/warm', (req, res) => res.send('warm'))
  app.get('/sse1', (req, res) => {
    res.setHeader('content-type', 'text/event-stream')
    res.flushHeaders()
    res.write(': s1\n\n')
    streams.set(1, res)
  })
  app.get('/sse2', (req, res) => {
    res.setHeader('content-type', 'text/event-stream')
    res.flushHeaders()
    res.write(': s2\n\n')
    streams.set(2, res)
  })
  app.get('/after/:id', (req, res) => res.send(`item=${req.params.id};`))
  const s = await listen(app)
  let sock
  try {
    sock = await connect(s.address().port)
    const warmSeen = readUntil(sock, (b) => b.includes('warm'))
    sock.write(`GET /warm HTTP/1.1\r\nhost: x\r\nx-pad: ${'p'.repeat(9000)}\r\n\r\n`)
    await warmSeen

    const pad = 'q'.repeat(500)
    const afterReqs = Array.from({ length: 20 }, (_, i) => {
      const conn = i === 19 ? 'connection: close\r\n' : ''
      return `GET /after/${i} HTTP/1.1\r\nhost: x\r\nx-pad: ${pad}\r\n${conn}\r\n`
    }).join('')
    const stream1Seen = readUntil(sock, (b) => b.includes(': s1\n\n'))
    sock.write(`GET /sse1 HTTP/1.1\r\nhost: x\r\n\r\nGET /sse2 HTTP/1.1\r\nhost: x\r\n\r\n${afterReqs}`)
    await stream1Seen

    const stream2Seen = readUntil(sock, (b) => b.includes(': s2\n\n'))
    streams.get(1).end()
    await stream2Seen

    const fullPromise = readUntil(sock, (b) => b.includes('item=19;'))
    streams.get(2).end()
    const full = await fullPromise
    const found = [...full.matchAll(/item=(\d+);/g)].map((m) => Number(m[1]))
    assert.deepEqual(
      found,
      Array.from({ length: 20 }, (_, i) => i),
    )
  } finally {
    sock?.destroy()
    await new Promise((r) => {
      s.closeAllConnections?.()
      s.close(r)
    })
  }
})

test('9: backpressured disconnect without close listener leaks zero Request handles', { skip: isExpress }, async () => {
  const { liveRequestCount, abortWatchCount } = require('../../index.js')
  const gc = exposeGc()
  const app = express()
  const chunk = Buffer.alloc(64 * 1024, 'b')
  app.get('/big', (req, res) => {
    res.setHeader('content-type', 'text/event-stream')
    res.flushHeaders()
    sendPausedBurst(res, chunk, undefined, false)
  })
  const s = await listen(app)
  try {
    for (let i = 0; i < 10; i++) {
      gc()
      await sleep(10)
      if (liveRequestCount() === 0) break
    }
    const baseLive = liveRequestCount()
    const baseWatches = abortWatchCount()
    for (let i = 0; i < 5; i++) {
      const sock = await connect(s.address().port)
      sock.pause()
      sock.write('GET /big HTTP/1.1\r\nhost: x\r\n\r\n')
      await sleep(30)
      assert.equal(abortWatchCount(), baseWatches, 'Test 9 must not attach a close listener')
      sock.destroy()
    }
    let live = liveRequestCount()
    for (let i = 0; i < 40 && live > baseLive; i++) {
      gc()
      await sleep(25)
      live = liveRequestCount()
    }
    assert.equal(abortWatchCount(), baseWatches, 'abortWatchCount must remain at baseline')
    assert.ok(live <= baseLive, `expected liveRequestCount <= ${baseLive}, got ${live}`)
  } finally {
    await new Promise((r) => s.close(r))
  }
})

async function assertPausedPreempted(mode) {
  const chunk = Buffer.alloc(64 * 1024, 'c')
  const app = express()
  let targetReq
  let stop
  let onBp
  const backpressured = new Promise((r) => {
    onBp = r
  })
  app.get('/big', (req, res) => {
    targetReq = req
    res.setHeader('content-type', 'text/event-stream')
    res.flushHeaders()
    stop = sendPausedBurst(res, chunk, onBp)
  })
  const s = await listen(app)
  let sock
  let serverClosed = false
  try {
    sock = await connect(s.address().port)
    sock.pause()
    const clientClosed = new Promise((r) => sock.once('close', () => r(true)))
    sock.on('error', () => {})
    sock.write('GET /big HTTP/1.1\r\nhost: x\r\n\r\n')
    await Promise.race([backpressured, sleep(500)])
    await sleep(20)
    if (mode === 'closeAll') s.closeAllConnections()
    else targetReq.socket.destroy()
    serverClosed = await Promise.race([new Promise((r) => s.close(() => r(true))), sleep(1000).then(() => false)])
    assert.equal(serverClosed, true, `${mode} hung server.close() under backpressure`)
    sock.resume()
    const done = await Promise.race([clientClosed, sleep(1000).then(() => false)])
    assert.equal(done, true, `${mode} client did not close after resume`)
  } finally {
    stop?.()
    sock?.destroy()
    if (!serverClosed) {
      s.closeAllConnections?.()
      await new Promise((r) => s.close(r))
    }
  }
}

async function openPausedBackpressure(s, count) {
  const socks = []
  for (let i = 0; i < count; i++) {
    const sock = await connect(s.address().port)
    sock.pause()
    sock.on('error', () => {})
    const closed = new Promise((r) => sock.once('close', () => r(true)))
    sock.write('GET /big HTTP/1.1\r\nhost: x\r\n\r\n')
    socks.push({ sock, closed })
  }
  return socks
}

async function assertSocketDestroyReleasesWhileOpen() {
  const chunk = Buffer.alloc(64 * 1024, 'c')
  const app = express()
  const handlers = []
  app.get('/big', (req, res) => {
    let onBp
    const backpressured = new Promise((r) => {
      onBp = r
    })
    res.setHeader('content-type', 'text/event-stream')
    res.flushHeaders()
    const stop = sendPausedBurst(res, chunk, onBp)
    handlers.push({ req, stop, backpressured })
  })
  const s = await listen(app)
  let socks = []
  let serverClosed = false
  try {
    socks = await openPausedBackpressure(s, 3)
    while (handlers.length < 3) await sleep(10)
    await Promise.all(handlers.map((h) => Promise.race([h.backpressured, sleep(500)])))
    await sleep(50)
    const fdCount = () => fs.readdirSync('/proc/self/fd').length
    const fdsDuring = process.platform === 'linux' ? fdCount() : 0
    for (const h of handlers) h.req.socket.destroy()
    if (process.platform === 'linux') {
      let fdsAfter = fdCount()
      for (let i = 0; i < 40 && fdsAfter > fdsDuring - 3; i++) {
        await sleep(25)
        fdsAfter = fdCount()
      }
      assert.ok(fdsAfter <= fdsDuring - 3, `expected <= ${fdsDuring - 3} fds before close(), got ${fdsAfter}`)
    }
    serverClosed = await Promise.race([new Promise((r) => s.close(() => r(true))), sleep(1000).then(() => false)])
    assert.equal(serverClosed, true, 'socketDestroy hung server.close() under backpressure')
    for (const c of socks) c.sock.resume()
    const closed = await Promise.all(socks.map((c) => Promise.race([c.closed, sleep(1000).then(() => false)])))
    assert.deepEqual(closed, [true, true, true], 'socketDestroy clients did not close after resume')
  } finally {
    for (const h of handlers) h.stop()
    for (const c of socks) c.sock.destroy()
    if (!serverClosed) {
      s.closeAllConnections?.()
      await new Promise((r) => s.close(r))
    }
  }
}

test('10: closeAllConnections() and req.socket.destroy() preempt backpressured paused SSE streams', async () => {
  await assertPausedPreempted('closeAll')
  await assertSocketDestroyReleasesWhileOpen()
})

test('11: fragmented HTTP/2 preface across two writes receives h2 SETTINGS frame', {
  skip: isExpress || onUv,
}, async () => {
  const app = express()
  app.get('/', (req, res) => res.send('ok'))
  const s = await listen(app)
  try {
    const sock = await connect(s.address().port)
    const frame = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout waiting for h2 SETTINGS')), 1500)
      sock.once('data', (d) => {
        clearTimeout(timer)
        resolve(d)
      })
      sock.on('error', reject)
    })
    sock.write('PR')
    await sleep(20)
    sock.write('I * HTTP/2.0\r\n\r\nSM\r\n\r\n')
    const data = await frame
    assert.ok(data.length >= 9, `short h2 response: ${data.length}`)
    assert.equal(data[3], 4, 'expected HTTP/2 SETTINGS frame type 4')
    sock.destroy()
  } finally {
    await new Promise((r) => s.close(r))
  }
})

test('12: multiple Connection request headers (keep-alive + close) force close after SSE', async () => {
  const app = express()
  app.get('/sse', (req, res) => {
    res.setHeader('content-type', 'text/event-stream')
    res.flushHeaders()
    res.write(': open\n\n')
    res.end()
  })
  const s = await listen(app)
  try {
    const sock = await connect(s.address().port)
    let raw = ''
    const closed = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`did not close; got ${JSON.stringify(raw)}`)), 1500)
      sock.on('data', (c) => {
        raw += c.toString('latin1')
      })
      sock.on('close', () => {
        clearTimeout(timer)
        resolve(true)
      })
    })
    sock.write('GET /sse HTTP/1.1\r\nhost: x\r\nConnection: keep-alive\r\nConnection: close\r\n\r\n')
    await closed
    assert.match(raw, /^connection:\s*close\r$/im)
  } finally {
    await new Promise((r) => s.close(r))
  }
})

test('13: Connection close request overrides res Connection keep-alive and avoids duplicate TE chunked', {
  skip: isExpress,
}, async () => {
  const app = express()
  app.get('/conn', (req, res) => {
    res.setHeader('content-type', 'text/event-stream')
    res.setHeader('connection', 'keep-alive')
    res.flushHeaders()
    res.end('ok')
  })
  app.get('/te', (req, res) => {
    res.setHeader('transfer-encoding', ['chunked', 'chunked'])
    res.flushHeaders()
    res.write('hi')
    res.end()
  })
  const s = await listen(app)
  try {
    const sock1 = await connect(s.address().port)
    let raw1 = ''
    const c1 = new Promise((resolve) => {
      sock1.on('data', (c) => {
        raw1 += c.toString('latin1')
      })
      sock1.on('close', resolve)
    })
    sock1.write('GET /conn HTTP/1.1\r\nhost: x\r\nConnection: close\r\n\r\n')
    await c1
    assert.match(raw1, /^connection:\s*close\r$/im)
    assert.doesNotMatch(raw1, /^connection:\s*keep-alive\r$/im)

    const sock2 = await connect(s.address().port)
    let raw2 = ''
    const c2 = new Promise((resolve) => {
      sock2.on('data', (c) => {
        raw2 += c.toString('latin1')
      })
      sock2.on('close', resolve)
    })
    sock2.write('GET /te HTTP/1.1\r\nhost: x\r\nConnection: close\r\n\r\n')
    await c2
    const teCount = raw2.match(/^transfer-encoding:/gim)?.length ?? 0
    assert.equal(teCount, 1, raw2)
    assert.ok(raw2.includes('hi'), raw2)
  } finally {
    await new Promise((r) => s.close(r))
  }
})

test('14: compression matches x-no-transform token and flushHeaders + next preserves req.next', async () => {
  const app = express()
  app.use(compression({ threshold: 0 }))
  app.get('/nt', (req, res) => {
    res.setHeader('content-type', 'application/json')
    res.setHeader('cache-control', 'public, x-no-transform=1')
    res.flushHeaders()
    res.write(`{"ok":true,"pad":"${'a'.repeat(200)}"}`)
    res.end()
  })
  app.use('/nf', (req, res, next) => {
    res.setHeader('content-type', 'text/event-stream')
    res.flushHeaders()
    next()
  })
  app.get('/nf', (req, res) => res.sendFile('/definitely-missing-rx16-path'))
  app.use((err, req, res, _next) => res.end(`caught:${err.code}`))

  const s = await listen(app)
  try {
    const base = `http://127.0.0.1:${s.address().port}`
    const ntRes = await fetch(`${base}/nt`, { headers: { 'accept-encoding': 'gzip' } })
    assert.equal(ntRes.headers.get('content-encoding'), 'gzip')
    assert.match(ntRes.headers.get('vary') ?? '', /accept-encoding/i)
    assert.equal((await ntRes.json()).ok, true)

    const nfRes = await fetch(`${base}/nf`)
    assert.equal(await nfRes.text(), 'caught:ENOENT')
  } finally {
    await new Promise((r) => s.close(r))
  }
})
