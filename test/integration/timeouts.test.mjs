// RX-09 AC-4: keepAliveTimeout, headersTimeout and requestTimeout close slow or idle clients on
// time (±100 ms). On express, Node checks these every connectionsCheckingInterval (30 s by
// default), so the test server sets it to 50 ms.
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { test } from 'node:test'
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
    const s = net.connect(port, '127.0.0.1')
    let t0
    let got = ''
    s.on('connect', () => {
      t0 = performance.now()
      s.write(data)
    })
    s.on('data', (c) => {
      got += c
    })
    s.on('close', () => resolve({ ms: performance.now() - t0, got }))
    s.on('error', () => {})
  })
}

const near = (ms, want) => assert.ok(Math.abs(ms - want) <= 100, `closed after ${ms.toFixed(0)} ms, want ${want} ±100`)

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
