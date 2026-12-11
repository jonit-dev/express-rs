// RX-21 Phase 1: the libuv lane serves hello and the basic Express cases end to end. Always runs on the
// uv lane (the switch is per app), so it does not depend on LANE=uv. Skipped on real Express.
import assert from 'node:assert/strict'
import { existsSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import net from 'node:net'
import { test } from 'node:test'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { isExpress, start } from './_target.mjs'

const require = createRequire(import.meta.url)
// The lane is unix-only for now (src/lib.rs): Windows builds have no UvServer (agy RX-21 gate).
const opts = { skip: isExpress || !require('../../index.js').UvServer }
// Linux lists open fds in /proc/self/fd, macOS in /dev/fd.
const FD_DIR = ['/proc/self/fd', '/dev/fd'].find((d) => existsSync(d))
function uvApp() {
  const express = require('../../lib/express.js')
  return Object.assign(express(), { [Symbol.for('express-rs.lane')]: 'uv' })
}
const express = require('../../lib/express.js')

test('hello: params, query and json come back through the real Express router', opts, async () => {
  const app = uvApp()
  app.get('/users/:id', (req, res) => res.json({ id: req.params.id, q: req.query.q }))
  const s = await start(app)
  try {
    const r = await fetch(`${s.base}/users/42?q=x`)
    assert.equal(r.status, 200)
    assert.match(r.headers.get('content-type'), /application\/json/)
    assert.deepEqual(await r.json(), { id: '42', q: 'x' })
  } finally {
    await s.close()
  }
})

test('404, error handler, a buffered json body and a reply sent from a timer', opts, async () => {
  const app = uvApp()
  app.post('/echo', express.json(), (req, res) => res.status(201).json({ echo: req.body }))
  app.get('/late', (req, res) => setTimeout(() => res.send('late'), 20))
  app.get('/boom', () => {
    throw new Error('boom')
  })
  app.use((err, req, res, next) => res.status(502).send(`handled ${err.message}`))
  const s = await start(app)
  try {
    assert.equal((await fetch(`${s.base}/nope`)).status, 404)
    const post = await fetch(`${s.base}/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ a: [1, 2] }),
    })
    assert.equal(post.status, 201)
    assert.deepEqual(await post.json(), { echo: { a: [1, 2] } })
    const late = await fetch(`${s.base}/late`) // the reply comes from a timer: woken through uv_async
    assert.equal(await late.text(), 'late')
    const boom = await fetch(`${s.base}/boom`)
    assert.deepEqual([boom.status, await boom.text()], [502, 'handled boom'])
  } finally {
    await s.close()
  }
})

test('keep-alive and 200 parallel requests, then close() ends open connections', opts, async () => {
  const app = uvApp()
  app.get('/n/:n', (req, res) => res.send(req.params.n))
  const s = await start(app)
  try {
    const all = await Promise.all(
      Array.from({ length: 200 }, (_, i) => fetch(`${s.base}/n/${i}`).then((r) => r.text())),
    )
    assert.deepEqual(
      all,
      Array.from({ length: 200 }, (_, i) => String(i)),
    )
  } finally {
    await s.close() // fetch keeps its sockets open: close() must not wait for them
  }
})

test('pipelined requests on one socket are answered in order', opts, async () => {
  const app = uvApp()
  app.get('/p/:n', (req, res) => res.send(`r${req.params.n}`))
  const s = await start(app)
  const sock = net.connect(new URL(s.base).port, '127.0.0.1')
  try {
    const req = (n) => `GET /p/${n} HTTP/1.1\r\nHost: x\r\n\r\n`
    sock.write(`${req(1)}${req(2)}GET /p/3 HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`)
    let text = ''
    for await (const chunk of sock) text += chunk
    assert.deepEqual(
      text.match(/\r\n\r\n(r\d)/g)?.map((m) => m.slice(4)),
      ['r1', 'r2', 'r3'],
    )
  } finally {
    sock.destroy()
    await s.close()
  }
})

test(
  'RX-22: a streamed reply and a body over 1 MiB are served; a reply that ignores the body is not cut',
  opts,
  async () => {
    const app = uvApp()
    app.get('/stream', (req, res) => {
      res.write('a')
      setTimeout(() => res.end('b'), 10)
    })
    app.post('/count', async (req, res) => {
      let n = 0
      for await (const c of req) n += c.length
      res.send(String(n))
    })
    app.post('/ignore', (req, res) => res.send('ok'))
    const s = await start(app)
    try {
      assert.equal(await (await fetch(`${s.base}/stream`)).text(), 'ab')
      const big = await fetch(`${s.base}/count`, { method: 'POST', body: Buffer.alloc(8 * 1024 * 1024) })
      assert.equal(await big.text(), String(8 * 1024 * 1024))
      const ignored = await fetch(`${s.base}/ignore`, { method: 'POST', body: Buffer.alloc(8 * 1024 * 1024) })
      assert.equal(await ignored.text(), 'ok')
    } finally {
      await s.close()
    }
  },
)

test('a destroyed socket and a malformed request do not take the server down', opts, async () => {
  const app = uvApp()
  app.get('/kill', (req, res) => req.socket.destroy())
  app.get('/ok', (req, res) => res.send('ok'))
  const s = await start(app)
  try {
    await assert.rejects(fetch(`${s.base}/kill`))
    const raw = net.connect(new URL(s.base).port, '127.0.0.1')
    raw.resume()
    raw.write('NOT HTTP AT ALL\r\n\r\n')
    await new Promise((r) => raw.once('close', r))
    assert.equal(await (await fetch(`${s.base}/ok`)).text(), 'ok')
  } finally {
    await s.close()
  }
})

test('a big reply that ends the connection closes it, and an aborted big download leaks no fd', opts, async () => {
  const app = uvApp()
  const big = Buffer.alloc(8 * 1024 * 1024, 'x')
  app.get('/big', (req, res) => res.send(big))
  const s = await start(app)
  const port = new URL(s.base).port
  const fds = () => readdirSync(FD_DIR).length
  try {
    // Connection: close after more bytes than one try_write takes: hyper is done while writes are queued.
    const sock = net.connect(port, '127.0.0.1')
    let got = 0
    sock.on('data', (d) => {
      got += d.length
    })
    sock.write('GET /big HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')
    await Promise.race([
      new Promise((r) => sock.once('close', r)),
      new Promise((_, rej) => setTimeout(() => rej(new Error(`server never closed (${got} bytes)`)), 3000)),
    ])
    assert.ok(got > big.length)
    const base = fds()
    for (let i = 0; i < 10; i++) {
      const c = net.connect(port, '127.0.0.1')
      c.write('GET /big HTTP/1.1\r\nHost: x\r\n\r\n')
      await new Promise((r) => c.once('data', r))
      c.resetAndDestroy()
    }
    await new Promise((r) => setTimeout(r, 300))
    assert.ok(fds() <= base + 1, `fd leak: ${base} -> ${fds()}`)
  } finally {
    await s.close()
  }
})

// agy RX-21 gate: a uv server whose listen() failed kept a strong reference to the app forever.
test('an app whose listen() fails (EADDRINUSE) can be garbage collected', opts, async () => {
  setFlagsFromString('--expose-gc')
  const gc = runInNewContext('gc')
  const holder = net.createServer().listen(0, '127.0.0.1')
  await new Promise((r) => holder.once('listening', r))
  const port = holder.address().port
  const refs = []
  try {
    for (let i = 0; i < 10; i++) {
      const app = uvApp()
      app.get('/', (req, res) => res.send('x'))
      const server = app.listen(port, '127.0.0.1')
      await new Promise((r) => server.once('error', r))
      refs.push(new WeakRef(app))
    }
    for (let i = 0; i < 6 && refs.some((r) => r.deref()); i++) {
      await new Promise((r) => setImmediate(r))
      gc()
    }
    // The last app can stay reachable from this test's own frame; the Tokio lane shows the same 1.
    // Before the fix every uv app stayed alive (10 of 10).
    assert.ok(refs.filter((r) => r.deref()).length <= 1)
  } finally {
    holder.close()
  }
})

test('agy RX-22 gate: a 64 KiB pipelined POST delivers all 65,536 bytes', opts, async () => {
  const app = uvApp()
  app.get('/slow', (req, res) => setTimeout(() => res.send('slow'), 40))
  app.post('/echo', async (req, res) => {
    let n = 0
    for await (const c of req) n += c.length
    res.send(String(n))
  })
  const s = await start(app)
  const sock = net.connect(new URL(s.base).port, '127.0.0.1')
  try {
    const body = Buffer.alloc(65536, 97)
    sock.write('GET /slow HTTP/1.1\r\nHost: x\r\n\r\n')
    await new Promise((r) => setTimeout(r, 5))
    sock.write(`POST /echo HTTP/1.1\r\nHost: x\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`)
    sock.write(body.subarray(0, 32768))
    await new Promise((r) => setTimeout(r, 5))
    sock.write(body.subarray(32768))
    let text = ''
    for await (const chunk of sock) text += chunk
    assert.match(text, /\r\n\r\n65536$/)
  } finally {
    sock.destroy()
    await s.close()
  }
})

test(
  'agy RX-22 gate: closeAllConnections() inside a handler that also replies does not crash or hang',
  opts,
  async () => {
    const app = uvApp()
    let srv
    app.get('/drop', (req, res) => {
      srv.closeAllConnections()
      res.send('bye')
    })
    const server = await new Promise((resolve, reject) => {
      const l = app.listen(0, '127.0.0.1', (err) => (err ? reject(err) : resolve(l)))
    })
    srv = server
    try {
      await assert.rejects(fetch(`http://127.0.0.1:${server.address().port}/drop`))
    } finally {
      await new Promise((r) => server.close(r))
    }
  },
)
