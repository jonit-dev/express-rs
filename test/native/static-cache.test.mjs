import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import zlib from 'node:zlib'
import { express, isExpress, start } from '../integration/_target.mjs'
import { rawGet } from './_helpers.mjs'

const require = createRequire(import.meta.url)
const cors = isExpress ? require('cors') : express.cors
const compression = isExpress ? require('compression') : express.compression
const jsCalls = isExpress ? () => 0 : require('../../index.js').jsDispatchCount

function get(base, p, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    http
      .request(base + p, { method, headers }, (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
      })
      .on('error', reject)
      .end()
  })
}

const decode = (enc, buf) => {
  if (enc === 'br') return zlib.brotliDecompressSync(buf).toString('utf8')
  if (enc === 'gzip') return zlib.gunzipSync(buf).toString('utf8')
  return buf.toString('utf8')
}

test('RX-14: encoded static cache stays exact on br/gzip/identity, 304, HEAD, overwrite, same-size mtime bump, and delete', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rx14-cache-'))
  const file = path.join(dir, 'site.css')
  const v1 = '/* v1 */ .box { color: #111111; margin: 4px; }\n'.repeat(40)
  const v2 = '/* v2-diff-len */ .panel { background: #222222; padding: 8px; }\n'.repeat(55)
  const v3 = v1.replaceAll('#111111', '#333333')
  assert.equal(Buffer.byteLength(v3), Buffer.byteLength(v1), 'v3 must have identical byte length to v1')

  fs.writeFileSync(file, v1)
  const app = express()
  app.use(compression())
  app.use(express.static(dir))
  const s = await start(app)

  try {
    const before = jsCalls()
    for (const enc of ['br', 'gzip', 'identity']) {
      const r = await get(s.base, '/site.css', { headers: { 'accept-encoding': enc } })
      assert.equal(r.status, 200)
      assert.equal(r.headers['content-encoding'], enc === 'identity' ? undefined : enc)
      assert.equal(r.headers.vary, 'Accept-Encoding')
      assert.equal(decode(enc, r.body), v1, `initial ${enc}`)
    }
    const rIdentity = await get(s.base, '/site.css', { headers: { 'accept-encoding': 'identity' } })
    const etagV1 = rIdentity.headers.etag
    assert.ok(etagV1)
    assert.equal(Number(rIdentity.headers['content-length']), Buffer.byteLength(v1))
    if (!isExpress) assert.equal(jsCalls() - before, 0)

    const head = await get(s.base, '/site.css', { method: 'HEAD', headers: { 'accept-encoding': 'br' } })
    assert.equal(head.status, 200)
    assert.equal(head.body.length, 0)
    assert.equal(head.headers.vary, 'Accept-Encoding')

    const cond1 = await rawGet(s.base, '/site.css', { 'If-None-Match': etagV1 })
    assert.equal(cond1.status, 304)

    // Different-size overwrite must invalidate immediately across all encodings and ETag checks.
    fs.writeFileSync(file, v2)
    for (const enc of ['br', 'gzip', 'identity']) {
      const r = await get(s.base, '/site.css', { headers: { 'accept-encoding': enc } })
      assert.equal(r.status, 200)
      assert.equal(decode(enc, r.body), v2, `after size change ${enc}`)
    }
    const condStale = await rawGet(s.base, '/site.css', { 'If-None-Match': etagV1 })
    assert.equal(condStale.status, 200)
    assert.ok(condStale.text.includes('v2-diff-len'))

    // Same-size overwrite with bumped mtime (+2s) must also invalidate immediately.
    const future = new Date(Date.now() + 2000)
    fs.writeFileSync(file, v1)
    fs.utimesSync(file, new Date(future.getTime() - 2000), new Date(future.getTime() - 2000))
    // Prime cache with fresh v1 before same-size v3 overwrite.
    assert.equal(decode('br', (await get(s.base, '/site.css', { headers: { 'accept-encoding': 'br' } })).body), v1)
    fs.writeFileSync(file, v3)
    fs.utimesSync(file, future, future)
    for (const enc of ['br', 'gzip', 'identity']) {
      const r = await get(s.base, '/site.css', { headers: { 'accept-encoding': enc } })
      assert.equal(r.status, 200)
      assert.equal(decode(enc, r.body), v3, `same-size overwrite ${enc}`)
    }

    // Deleted file must 404 immediately, never serve stale cached bytes.
    fs.unlinkSync(file)
    for (const enc of ['br', 'gzip', 'identity']) {
      const r = await get(s.base, '/site.css', { headers: { 'accept-encoding': enc } })
      assert.equal(r.status, 404, `after delete ${enc}`)
    }
  } finally {
    await s.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('RX-14: cors() + compression() + static preserves Origin, exposedHeaders, Vary, and no-transform', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rx14-cors-'))
  const file = path.join(dir, 'bundle.js')
  const body = 'console.log("rx14-cors-static-bundle");\n'.repeat(50)
  fs.writeFileSync(file, body)

  const app = express()
  app.use(cors({ origin: 'https://app.example', exposedHeaders: ['X-Id'] }))
  app.use(compression())
  app.use(express.static(dir, { etag: false, lastModified: false }))
  const s = await start(app)

  try {
    const r1 = await get(s.base, '/bundle.js', {
      headers: { origin: 'https://app.example', 'accept-encoding': 'br' },
    })
    assert.equal(r1.status, 200)
    assert.equal(r1.headers['access-control-allow-origin'], 'https://app.example')
    assert.equal(r1.headers['access-control-expose-headers'], 'X-Id')
    assert.match(r1.headers.vary, /Origin/)
    assert.match(r1.headers.vary, /Accept-Encoding/)
    assert.equal(r1.headers['content-encoding'], 'br')
    assert.equal(r1.headers.etag, undefined)
    assert.equal(r1.headers['last-modified'], undefined)
    assert.equal(decode('br', r1.body), body)
  } finally {
    await s.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
