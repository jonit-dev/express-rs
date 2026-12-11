// RX-09 AC-4: keepAliveTimeout, headersTimeout and requestTimeout close slow or idle clients on
// time (±100 ms). On express, Node checks these every connectionsCheckingInterval (30 s by
// default), so the test server sets it to 50 ms.
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { after, test } from 'node:test'
import { hostLag } from './_lag.mjs'
import { express, isExpress } from './_target.mjs'

async function listen(app, timeouts) {
  const server = isExpress ? http.createServer({ connectionsCheckingInterval: 50 }, app) : null
  const s = await new Promise((resolve) => {
    if (server) server.listen(0, '127.0.0.1', () => resolve(server))
    else {
      const rs = app.listen(0, '127.0.0.1', () => resolve(rs))
    }
  })
  Object.assign(s, timeouts)
  return s
}

// Connects, writes `data`, and resolves with ms from connect to the server closing the socket.
function closedAfter(port, data) {
  return new Promise((resolve) => {
    // t0 is taken before connect: the server counts from the accept, so a late 'connect' event on a busy host must
    // not make the close look early.
    const t0 = performance.now()
    const s = net.connect(port, '127.0.0.1')
    let got = ''
    s.on('connect', () => s.write(data))
    s.on('data', (c) => {
      got += c
    })
    s.on('close', () => resolve({ ms: performance.now() - t0, got }))
    s.on('error', () => {})
  })
}

// Never early. Late by 100 ms plus twice the scheduler pause the host probe saw while the client waited.
const lag = await hostLag()
after(() => lag.stop())
const near = (ms, want) => {
  const end = performance.timeOrigin + performance.now()
  const pause = lag.gap(end - ms - 50, end)
  assert.ok(
    ms >= want - 100 && ms <= want + 100 + 2 * pause,
    `closed after ${ms.toFixed(0)} ms, want ${want} ±100 (+2x host pause ${pause.toFixed(0)} ms)`,
  )
}

// Node 24 adds keepAliveTimeoutBuffer (1000 ms default) to keepAliveTimeout for the socket timeout.
test('keepAliveTimeout (+ keepAliveTimeoutBuffer) closes an idle keep-alive connection on time', async () => {
  const app = express()
  app.get('/', (req, res) => res.send('ok'))
  const server = await listen(app, { keepAliveTimeout: 300 })
  try {
    const { port } = server.address()
    const r = await new Promise((resolve) => {
      const s = net.connect(port, '127.0.0.1', () => s.write('GET / HTTP/1.1\r\nhost: x\r\n\r\n'))
      let answeredAt
      s.on('data', () => {
        answeredAt ??= performance.now()
      })
      s.on('close', () => resolve(performance.now() - answeredAt))
    })
    near(r, 300 + (server.keepAliveTimeoutBuffer ?? 1000))
  } finally {
    server.close()
  }
})

test('headersTimeout closes a client that never finishes its headers', async () => {
  const app = express()
  app.get('/', (req, res) => res.send('ok'))
  const server = await listen(app, { headersTimeout: 400, requestTimeout: 2000 })
  try {
    const r = await closedAfter(server.address().port, 'GET / HTTP/1.1\r\nhost: x\r\n')
    near(r.ms, 400)
  } finally {
    server.close()
  }
})

test('requestTimeout closes a client whose body never finishes', async () => {
  const app = express()
  app.post('/', (req, res) => {
    req.resume()
    req.on('end', () => res.send('ok'))
  })
  const server = await listen(app, { headersTimeout: 300, requestTimeout: 700 })
  try {
    const r = await closedAfter(
      server.address().port,
      'POST / HTTP/1.1\r\nhost: x\r\ncontent-length: 100\r\n\r\n0123456789',
    )
    near(r.ms, 700)
  } finally {
    server.close()
  }
})

// agy RX-09 gate #2: closeIdleConnections() must not switch off headersTimeout for a partial head.
// (After close(), Node stops checking timeouts; express-rs keeps them, see PRD-RX-09 Decisions.)
test('after closeIdleConnections(), a client with a partial head is still closed at headersTimeout', async () => {
  const app = express()
  app.get('/', (req, res) => res.send('ok'))
  const server = await listen(app, { headersTimeout: 400, requestTimeout: 2000 })
  try {
    const sock = closedAfter(server.address().port, 'GET / HTTP/1.1\r\nhost: x\r\n')
    await new Promise((r) => setTimeout(r, 20))
    server.closeIdleConnections()
    const r = await Promise.race([sock, new Promise((r2) => setTimeout(() => r2({ ms: Infinity }), 2000))])
    near(r.ms, 400)
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

// agy RX-09 gate #3: requestTimeout must reach a body reader that listens only for data/error/end.
test('requestTimeout errors a body reader that has no close/aborted listener', async () => {
  let outcome = 'pending'
  const app = express()
  app.post('/up', (req, res) => {
    req.on('data', () => {})
    req.on('error', (e) => {
      outcome = `error:${e.code}`
    })
    req.on('end', () => {
      outcome = 'end'
      res.send('ok')
    })
  })
  const server = await listen(app, { headersTimeout: 200, requestTimeout: 300 })
  try {
    await closedAfter(server.address().port, 'POST /up HTTP/1.1\r\nhost: x\r\ncontent-length: 100\r\n\r\n0123456789')
    for (let i = 0; i < 300 && outcome === 'pending'; i++) await new Promise((r) => setTimeout(r, 10))
    assert.equal(outcome, 'error:ECONNRESET')
  } finally {
    server.close()
  }
})

// A slow second request must not leave the connection without an idle timer once it finishes.
test('keepAliveTimeout still closes a connection whose later request outlived the timeout', async () => {
  const app = express()
  app.get('/fast', (req, res) => res.send('ok'))
  app.get('/slow', (req, res) => setTimeout(() => res.send('ok'), 1000))
  const server = await listen(app, { keepAliveTimeout: 300, keepAliveTimeoutBuffer: 0 })
  try {
    const { port } = server.address()
    const r = await new Promise((resolve) => {
      const s = net.connect(port, '127.0.0.1', () => s.write('GET /fast HTTP/1.1\r\nhost: x\r\n\r\n'))
      let replies = 0
      let secondAt
      s.on('data', (c) => {
        for (const _ of String(c).matchAll(/HTTP\/1\.1 200/g)) replies++
        if (replies === 1 && !secondAt) {
          secondAt = 0
          s.write('GET /slow HTTP/1.1\r\nhost: x\r\n\r\n')
        } else if (replies === 2 && !secondAt) secondAt = performance.now()
      })
      s.on('close', () => resolve(performance.now() - secondAt))
      setTimeout(() => (s.destroy(), resolve(Number.POSITIVE_INFINITY)), 4000).unref()
    })
    near(r, 300)
  } finally {
    server.close()
  }
})
