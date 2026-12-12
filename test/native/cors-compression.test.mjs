import assert from 'node:assert/strict'
import http from 'node:http'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import zlib from 'node:zlib'
import { express, isExpress, start } from '../integration/_target.mjs'

const require = createRequire(import.meta.url)
const cors = isExpress ? require('cors') : express.cors
const compression = isExpress ? require('compression') : express.compression
const jsCalls = isExpress ? () => 0 : require('../../index.js').jsDispatchCount

// node:http keeps the encoded bytes (fetch would decode them).
function get(base, path, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    http
      .request(base + path, { method, headers }, (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
      })
      .on('error', reject)
      .end()
  })
}

const big = { items: Array.from({ length: 200 }, (_, i) => ({ i, name: `item-${i}` })) }

function makeApp(corsOptions) {
  const app = express()
  app.use(cors(corsOptions))
  app.use(compression())
  app.get('/data', (req, res) => res.json(big))
  app.get('/small', (req, res) => res.json({ ok: true }))
  return app
}

test('AC-4: a CORS preflight is answered with 0 JS calls', async () => {
  const s = await start(makeApp())
  try {
    const before = jsCalls()
    const r = await get(s.base, '/data', {
      method: 'OPTIONS',
      headers: {
        origin: 'https://a.example',
        'access-control-request-method': 'PUT',
        'access-control-request-headers': 'x-a',
      },
    })
    assert.equal(r.status, 204)
    assert.equal(r.headers['access-control-allow-origin'], '*')
    assert.equal(r.headers['access-control-allow-methods'], 'GET,HEAD,PUT,PATCH,POST,DELETE')
    assert.equal(r.headers['access-control-allow-headers'], 'x-a')
    assert.equal(r.headers.vary, 'Access-Control-Request-Headers')
    // cors sets Content-Length: 0; hyper drops it on 204 (RFC 9110 §8.6), Node keeps it.
    assert.ok([undefined, '0'].includes(r.headers['content-length']))
    if (!isExpress) assert.equal(jsCalls() - before, 0)
  } finally {
    await s.close()
  }
})

test('AC-4: gzip and br responses decode to the original body; small bodies stay plain', async () => {
  const s = await start(makeApp())
  try {
    let r = await get(s.base, '/data', { headers: { 'accept-encoding': 'gzip' } })
    assert.equal(r.headers['content-encoding'], 'gzip')
    assert.equal(r.headers['access-control-allow-origin'], '*')
    assert.match(r.headers.vary, /Accept-Encoding/)
    assert.deepEqual(JSON.parse(zlib.gunzipSync(r.body)), big)

    r = await get(s.base, '/data', { headers: { 'accept-encoding': 'gzip, deflate, br' } })
    assert.equal(r.headers['content-encoding'], 'br')
    assert.deepEqual(JSON.parse(zlib.brotliDecompressSync(r.body)), big)

    r = await get(s.base, '/data', { headers: { 'accept-encoding': 'identity' } })
    assert.equal(r.headers['content-encoding'], undefined)
    assert.deepEqual(JSON.parse(r.body), big)

    r = await get(s.base, '/small', { headers: { 'accept-encoding': 'gzip' } })
    assert.equal(r.headers['content-encoding'], undefined)
    assert.equal(r.headers.vary, 'Accept-Encoding')
    assert.deepEqual(JSON.parse(r.body), { ok: true })

    r = await get(s.base, '/data', { method: 'HEAD', headers: { 'accept-encoding': 'gzip' } })
    assert.equal(r.headers['content-encoding'], undefined)
  } finally {
    await s.close()
  }
})

test('fixed origin with credentials sets Vary: Origin', async () => {
  const s = await start(makeApp({ origin: 'https://app.example', credentials: true, exposedHeaders: ['X-Id'] }))
  try {
    const r = await get(s.base, '/small', { headers: { origin: 'https://evil.example' } })
    assert.equal(r.headers['access-control-allow-origin'], 'https://app.example')
    assert.equal(r.headers['access-control-allow-credentials'], 'true')
    assert.equal(r.headers['access-control-expose-headers'], 'X-Id')
    assert.match(r.headers.vary, /Origin/)
  } finally {
    await s.close()
  }
})

test('a fixed-origin cors() sets its headers on a simple request and merges an earlier Vary', async () => {
  for (const [options, allow, vary] of [
    [undefined, '*', 'Accept'],
    [{ origin: 'https://fixed.example' }, 'https://fixed.example', 'Accept, Origin'],
  ]) {
    const app = express()
    app.use((req, res, next) => {
      res.setHeader('Vary', 'Accept')
      next()
    })
    app.use(cors(options))
    app.post('/p', (req, res) => res.json({ ok: true }))
    const s = await start(app)
    try {
      const r = await get(s.base, '/p', { method: 'POST', headers: { origin: 'https://other.example' } })
      assert.equal(r.status, 200)
      assert.equal(r.headers['access-control-allow-origin'], allow)
      assert.equal(r.headers.vary, vary)
    } finally {
      await s.close()
    }
  }
})

// Only the Rust-backed request reads its headers lazily; real express's cors always reads `origin`.
test('a fixed-origin cors() does not read the request origin header', { skip: isExpress }, async () => {
  const reads = []
  const app = express()
  app.use((req, res, next) => {
    req.headers = new Proxy(req.headers, {
      get(t, k) {
        reads.push(k)
        return Reflect.get(t, k)
      },
    })
    next()
  })
  app.use(cors())
  app.get('/p', (req, res) => res.end('ok'))
  const s = await start(app)
  try {
    const r = await get(s.base, '/p', { headers: { origin: 'https://other.example' } })
    assert.equal(r.headers['access-control-allow-origin'], '*')
    assert.ok(!reads.includes('origin'), `read headers: ${reads}`)
  } finally {
    await s.close()
  }
})

test('gzip preserves the strong ETag and status of a Unicode JSON reply', async () => {
  const app = express()
  app.set('etag', 'strong')
  app.use(compression())
  app.use((_req, res) => res.status(202).json({ value: '雪'.repeat(1024) }))
  const s = await start(app)
  try {
    const plain = await get(s.base, '/')
    const gzip = await get(s.base, '/', { headers: { 'accept-encoding': 'gzip' } })
    assert.equal(gzip.status, 202)
    assert.equal(gzip.headers['content-encoding'], 'gzip')
    assert.match(plain.headers.etag, /^"/)
    assert.equal(gzip.headers.etag, plain.headers.etag)
    assert.deepEqual(zlib.gunzipSync(gzip.body), plain.body)
  } finally {
    await s.close()
  }
})
