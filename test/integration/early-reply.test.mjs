// RX-22: a handler that replies before it reads a large upload must still deliver the reply. A close with unread
// bytes in the kernel receive queue makes Linux send RST, which can destroy the reply (Node and Tokio half-close first).

import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { test } from 'node:test'
import { express, isExpress, onUv, start } from './_target.mjs'

const ROUNDS = 50
const UPLOAD = Buffer.alloc(512 * 1024, 97)

async function server() {
  const app = express()
  app.post('/ignore', (req, res) => res.status(401).send('no'))
  app.get('/ok', (req, res) => res.send('ok'))
  return start(app)
}

// A raw client: sends the head and the whole upload, reads the reply, then waits for the server to end the
// connection. No half-close of its own. A reset at any point fails: Node and Tokio end it with a FIN.
function rawPost(base) {
  const { hostname, port } = new URL(base)
  return new Promise((resolve, reject) => {
    const sock = net.connect(Number(port), hostname, () => {
      sock.write(`POST /ignore HTTP/1.1\r\nHost: x\r\nContent-Length: ${UPLOAD.length}\r\n\r\n`)
      sock.write(UPLOAD)
    })
    let data = ''
    const timer = setTimeout(() => sock.destroy(new Error(`no end: ${JSON.stringify(data)}`)), 5000)
    sock.on('data', (d) => (data += d))
    sock.on('error', (e) => {
      clearTimeout(timer)
      reject(new Error(`${e.code ?? e.message} after ${JSON.stringify(data.slice(0, 60))}`))
    })
    sock.on('close', () => {
      clearTimeout(timer)
      resolve(data)
    })
  })
}

function request(base, path, { method = 'GET', body, agent } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(base + path, { method, agent, timeout: 4000 }, (res) => {
      let text = ''
      res.on('data', (d) => (text += d))
      res.on('end', () => resolve({ status: res.statusCode, text }))
    })
    req.on('timeout', () => req.destroy(new Error('client timeout')))
    req.on('error', reject)
    req.end(body)
  })
}

// Real Express keeps the connection open and dumps the upload; these raw-socket tests describe the FIN-based lanes.
test('a 401 sent before the upload is read reaches a raw client on fresh sockets', { skip: isExpress }, async () => {
  const s = await server()
  try {
    for (let i = 0; i < ROUNDS; i++) {
      const data = await rawPost(s.base)
      assert.match(data, /^HTTP\/1\.1 401 /, `round ${i}`)
    }
  } finally {
    await s.close()
  }
})

test('a 401 sent before the upload is read keeps the keep-alive client working', async () => {
  const s = await server()
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
  try {
    for (let i = 0; i < ROUNDS; i++) {
      const first = await request(s.base, '/ignore', { method: 'POST', body: UPLOAD, agent })
      assert.equal(first.status, 401, `round ${i}`)
      const second = await request(s.base, '/ok', { agent })
      assert.equal(second.text, 'ok', `round ${i}`)
    }
  } finally {
    agent.destroy()
    await s.close()
  }
})

// Real Express consumes the upload and keeps keep-alive; the Rust lanes drop an unread upload and close cleanly.
test('the reply to an unread upload carries Connection: close, as Node does', { skip: isExpress }, async () => {
  const s = await server()
  try {
    let closing = 0
    for (let i = 0; i < ROUNDS; i++) closing += /connection: close/i.test(await rawPost(s.base))
    assert.equal(closing, ROUNDS)
  } finally {
    await s.close()
  }
})

// A client that sends the upload, reads the reply and then neither ends nor reads on: it must not stall the server.
function silentClient(base, extra = 0, path = '/ignore') {
  const { hostname, port } = new URL(base)
  const sock = net.connect({ host: hostname, port: Number(port), allowHalfOpen: true }, () => {
    sock.write(`POST ${path} HTTP/1.1\r\nHost: x\r\nContent-Length: ${UPLOAD.length + extra}\r\n\r\n`)
    sock.write(UPLOAD)
  })
  sock.on('error', () => {})
  return sock
}

test('a client that never ends its side does not keep server.close() waiting', { skip: isExpress }, async () => {
  const s = await server()
  const sock = silentClient(s.base, 0, '/kill')
  await new Promise((r) => sock.once('data', r))
  const t0 = Date.now()
  await s.close()
  sock.destroy()
  assert.ok(Date.now() - t0 < 1500, `close took ${Date.now() - t0} ms`)
})

// The libuv lane keeps reading after its FIN, up to a bound (2 s, 4 MiB); past it the connection closes.
test('a client that keeps uploading after the reply is cut off at the byte bound', { skip: !onUv }, async () => {
  const s = await server()
  const total = 16 * 1024 * 1024
  const sock = silentClient(s.base, total)
  try {
    const t0 = Date.now()
    const ended = new Promise((r) => sock.once('close', r))
    const pump = setInterval(() => sock.destroyed || sock.write(UPLOAD), 5)
    await ended
    clearInterval(pump)
    assert.ok(Date.now() - t0 < 3500, `cut off after ${Date.now() - t0} ms`)
  } finally {
    sock.destroy()
    await s.close()
  }
})

// agy RX-22 gate: socket.destroy() aborts immediately instead of half-closing and lingering for 2 s.
test('req.socket.destroy() on an unread upload closes at once without lingering', { skip: isExpress }, async () => {
  const app = express()
  app.post('/kill', (req) => req.socket.destroy())
  const s = await start(app)
  const sock = silentClient(s.base, 0, '/kill')
  sock.resume()
  try {
    const t0 = Date.now()
    let timer
    await Promise.race([
      new Promise((r) => sock.once('close', r)),
      new Promise((_, rej) => {
        timer = setTimeout(() => rej(new Error('socket lingered past 1000 ms')), 1000)
      }),
    ])
    clearTimeout(timer)
    assert.ok(Date.now() - t0 < 1000)
  } finally {
    sock.destroy()
    await s.close()
  }
})
