// Regressions from the 2026-12-09 agy review: native stages must compose exactly like the
// Express middleware they replace. Every test runs on both targets.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { express, isExpress, onUv, start } from '../integration/_target.mjs'

const require = createRequire(import.meta.url)
const cors = isExpress ? require('cors') : express.cors
const compression = isExpress ? require('compression') : express.compression
const root = fileURLToPath(new URL('./fixtures/public', import.meta.url))

function get(base, p, headers = {}) {
  return new Promise((resolve, reject) => {
    http
      .get(base + p, { headers }, (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
      })
      .on('error', reject)
  })
}
const postJson = (base, p, body) =>
  fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
const errorType = (err, req, res, next) => res.status(err.status).json({ type: err.type })

test('cors() then static: the file response carries the CORS headers', async () => {
  const app = express()
  app.use(cors({ origin: 'https://app.example', exposedHeaders: ['X-Id'] }))
  app.use(express.static(root))
  const s = await start(app)
  try {
    const r = await get(s.base, '/style.css', { origin: 'https://app.example' })
    assert.equal(r.status, 200)
    assert.equal(r.headers['access-control-allow-origin'], 'https://app.example')
    assert.equal(r.headers['access-control-expose-headers'], 'X-Id')
    assert.match(r.headers.vary, /Origin/)
  } finally {
    await s.close()
  }
})

test('a smaller limit on one mount still answers 413 when another mount allows more', async () => {
  const app = express()
  app.use('/upload', express.json({ limit: '10mb' }))
  app.use('/api', express.json({ limit: '1kb' }))
  app.post('/api/x', (req, res) => res.json({ ok: true }))
  app.use(errorType)
  const s = await start(app)
  try {
    const r = await postJson(s.base, '/api/x', { pad: 'x'.repeat(2048) })
    assert.equal(r.status, 413)
    assert.deepEqual(await r.json(), { type: 'entity.too.large' })
  } finally {
    await s.close()
  }
})

test('a second json() after a parser that read the stream does not parse again', async () => {
  const app = express()
  app.use(express.json({ reviver: (k, v) => (typeof v === 'number' ? v * 2 : v) }))
  app.use(express.json())
  app.post('/x', (req, res) => res.json(req.body))
  const s = await start(app)
  try {
    const r = await postJson(s.base, '/x', { n: 21 })
    assert.deepEqual(await r.json(), { n: 42 })
  } finally {
    await s.close()
  }
})

// uv lane (this test and the next): the JS static layer and the JS compression package stream, and streamed replies are RX-22.
test('static before compression(): a large file served by the JS static layer stays plain', {
  skip: onUv,
}, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rx-big-'))
  fs.writeFileSync(path.join(dir, 'big.css'), '.a { color: red }\n'.repeat(70_000)) // ~1.2 MiB: over the native limit
  const app = express()
  app.use(express.static(dir))
  app.use(compression())
  const s = await start(app)
  try {
    const r = await get(s.base, '/big.css', { 'accept-encoding': 'gzip' })
    assert.equal(r.status, 200)
    assert.equal(r.headers['content-encoding'], undefined)
    assert.equal(r.body.length, 18 * 70_000)
  } finally {
    await s.close()
    fs.rmSync(dir, { recursive: true })
  }
})

test('one compression() instance shared by two apps compresses in both', { skip: onUv }, async () => {
  const shared = compression()
  const big = { items: Array.from({ length: 200 }, (_, i) => ({ i, name: `item-${i}` })) }
  const app1 = express()
  app1.use(shared)
  app1.get('/d', (req, res) => res.json(big))
  const app2 = express()
  app2.use((req, res, next) => next())
  app2.use(shared)
  app2.get('/d', (req, res) => res.json(big))
  const s1 = await start(app1)
  const s2 = await start(app2)
  try {
    assert.equal((await get(s1.base, '/d', { 'accept-encoding': 'gzip' })).headers['content-encoding'], 'gzip')
    assert.equal((await get(s2.base, '/d', { 'accept-encoding': 'gzip' })).headers['content-encoding'], 'gzip')
  } finally {
    await s1.close()
    await s2.close()
  }
})

test('a body that never arrives does not hold the request forever', { skip: isExpress }, async () => {
  const { RustServer } = require('../../index.js')
  const server = new RustServer()
  server.setTimeoutMs('requestTimeout', 300) // Node's requestTimeout bounds the body read
  server.addBody({ types: ['application/json'], limit: 1000 })
  server.setFallback((batch) => {
    for (const h of batch) h.reply(200, 'content-type:text/plain', 'ok')
  })
  const { port } = server.listen(0, '127.0.0.1')
  try {
    const reply = await new Promise((resolve) => {
      const sock = net.connect(port, '127.0.0.1', () =>
        sock.write('POST /x HTTP/1.1\r\nhost: a\r\ncontent-type: application/json\r\ncontent-length: 10\r\n\r\n'),
      )
      let data = ''
      sock.on('data', (c) => {
        data += c
      })
      sock.on('close', () => resolve(data))
      setTimeout(() => {
        sock.destroy()
        resolve('still waiting after 3 s')
      }, 3000)
    })
    assert.match(reply, /^HTTP\/1\.1 408/)
  } finally {
    server.close()
  }
})

test('res.end() accepts a plain Uint8Array body', async () => {
  const app = express()
  app.get('/u8', (req, res) => res.end(new Uint8Array([104, 105])))
  const s = await start(app)
  try {
    assert.equal(await (await fetch(`${s.base}/u8`)).text(), 'hi')
  } finally {
    await s.close()
  }
})
