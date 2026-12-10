// RX-16: HTTP/1.1 zero-buffer stream handoff correctness (Tokio, uv, and TARGET=express).
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import net from 'node:net'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { express } from './_target.mjs'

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
        const end = Math.min(off + 32 * 1024, payload.length)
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
