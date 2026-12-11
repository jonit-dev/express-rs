// Cross-target functional fairness tests across express, express-rs, fulmine, and Go net/http.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import http2 from 'node:http2'
import https from 'node:https'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'
import { createTestCerts } from '../integration/_certs.mjs'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const APP = path.join(ROOT, 'bench', 'workloads-app.mjs')
const TLS_APP = path.join(ROOT, 'bench', 'tls-app.mjs')
const GO_DIR = path.join(ROOT, 'bench', 'go-workloads')
const PUBLIC_CSS = fs.readFileSync(path.join(ROOT, 'bench', 'public', 'app.css'))
const TARGETS = ['express', 'express-rs', 'fulmine', 'go']
const TLS_TARGETS = ['express', 'express-rs', 'fulmine', 'go']

const children = new Set()
let tmpDir = ''
let goBin = ''
let addonPath = ''
let certFile = ''
let keyFile = ''
let tlsCa = ''

function resolveAddonPath() {
  if (process.env.NAPI_RS_NATIVE_LIBRARY_PATH) return process.env.NAPI_RS_NATIVE_LIBRARY_PATH
  const local = fs.readdirSync(ROOT).find((f) => f.startsWith('express-rs.') && f.endsWith('.node'))
  if (local) return ''
  try {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: ROOT,
      encoding: 'utf8',
    }).trim()
    const mainRoot = path.dirname(common)
    const fallback = fs.readdirSync(mainRoot).find((f) => f.startsWith('express-rs.') && f.endsWith('.node'))
    return fallback ? path.join(mainRoot, fallback) : ''
  } catch {
    return ''
  }
}

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'go-workloads-test-'))
  goBin = path.join(tmpDir, 'go-workloads')
  execFileSync('go', ['build', '-o', goBin, '.'], { cwd: GO_DIR, stdio: 'pipe' })
  addonPath = resolveAddonPath()
  const certs = createTestCerts()
  certFile = path.join(tmpDir, 'cert.pem')
  keyFile = path.join(tmpDir, 'key.pem')
  fs.writeFileSync(certFile, certs.cert)
  fs.writeFileSync(keyFile, certs.ecPkcs8Key)
  tlsCa = certs.ca
})

after(async () => {
  await Promise.all([...children].map(stopChild))
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true })
})

function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => child.kill('SIGKILL'), 500)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
    child.kill()
  })
}

async function freePort() {
  const srv = net.createServer()
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const { port } = srv.address()
  await new Promise((r) => srv.close(r))
  return port
}

async function boot(target, workload) {
  const port = await freePort()
  const env = { ...process.env, PORT: String(port), TARGET: target }
  if (addonPath) env.NAPI_RS_NATIVE_LIBRARY_PATH = addonPath
  const cmd = target === 'go' ? goBin : process.execPath
  const args = target === 'go' ? [workload] : [APP, workload]
  const child = spawn(cmd, args, { cwd: ROOT, env })
  children.add(child)
  let errOut = ''
  child.stderr.on('data', (d) => {
    errOut += d
  })
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => d.toString().includes('ready') && resolve())
    child.once('exit', (code) => reject(new Error(`${target} ${workload} exited (${code}): ${errOut}`)))
  })
  return {
    base: `http://127.0.0.1:${port}`,
    port,
    stop: async () => {
      children.delete(child)
      await stopChild(child)
    },
  }
}

function rawGet(port, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, method: 'GET', headers }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
    })
    req.on('error', reject)
    req.end()
  })
}

const json = async (res) => ({ status: res.status, headers: res.headers, body: await res.json() })
const postOrder = (base, body, headers = {}) =>
  fetch(`${base}/orders`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body })

async function testHello(target) {
  const s = await boot(target, 'hello')
  try {
    const a = await json(await fetch(`${s.base}/users/42?q=x`))
    const b = await json(await fetch(`${s.base}/users/43?q=y`))
    assert.equal(a.status, 200)
    assert.equal(b.status, 200)
    assert.deepEqual([a.body.id, a.body.q, b.body.id, b.body.q], ['42', 'x', '43', 'y'])
    assert.equal(typeof a.body.n, 'number')
    assert.ok(b.body.n > a.body.n)
  } finally {
    await s.stop()
  }
}

async function testRoutes1000(target) {
  const s = await boot(target, 'routes-1000')
  try {
    const first = await json(await fetch(`${s.base}/r0/1`))
    const a = await json(await fetch(`${s.base}/r987/42`))
    const b = await json(await fetch(`${s.base}/r987/42`))
    const miss = await fetch(`${s.base}/r1000/1`)
    assert.deepEqual([first.status, first.body.route, first.body.id], [200, 0, '1'])
    assert.deepEqual([a.status, a.body.route, a.body.id], [200, 987, '42'])
    assert.ok(b.body.n > a.body.n)
    assert.equal(miss.status, 404)
  } finally {
    await s.stop()
  }
}

async function testHelloPure(target) {
  const s = await boot(target, 'hello-pure')
  try {
    const a = await json(await fetch(`${s.base}/users/42?q=x`))
    const b = await json(await fetch(`${s.base}/users/43?q=y`))
    assert.deepEqual([a.status, b.status], [200, 200])
    assert.deepEqual([a.body.id, a.body.q, b.body.id, b.body.q], ['42', 'x', '43', 'y'])
    for (const { body } of [a, b]) assert.ok(body.n >= 0 && body.n < 1, `n is ${body.n}`)
    assert.notEqual(a.body.n, b.body.n) // a random per-request value, not a counter or a cached body
  } finally {
    await s.stop()
  }
}

async function testRoutesPure(target) {
  const s = await boot(target, 'routes-pure')
  try {
    const first = await json(await fetch(`${s.base}/r0/1`))
    const a = await json(await fetch(`${s.base}/r987/42`))
    const b = await json(await fetch(`${s.base}/r987/42`))
    const miss = await fetch(`${s.base}/r1000/1`)
    assert.deepEqual([first.status, first.body.route, first.body.id], [200, 0, '1'])
    assert.deepEqual([a.status, a.body.route, a.body.id], [200, 987, '42'])
    assert.ok(a.body.n >= 0 && a.body.n < 1 && a.body.n !== b.body.n)
    assert.equal(miss.status, 404)
  } finally {
    await s.stop()
  }
}

async function testRealisticStack(target) {
  const s = await boot(target, 'realistic-stack')
  try {
    const opts = { headers: { cookie: 'sid=abc', origin: 'https://app.example' } }
    const r1 = await fetch(`${s.base}/api/items/7`, opts)
    const b1 = await r1.json()
    const r2 = await fetch(`${s.base}/api/items/7`, opts)
    const b2 = await r2.json()
    assert.equal(r1.status, 200)
    assert.ok(r1.headers.get('access-control-allow-origin'))
    assert.equal(r1.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(b1.id, '7')
    assert.equal(b1.sid, 'abc')
    assert.equal(b1.items.length, 40)
    assert.deepEqual(b1.items[1], { id: 1, name: 'item-1', price: 3.5, tags: ['a', 'b'] })
    assert.ok(b2.n > b1.n)
  } finally {
    await s.stop()
  }
}

async function testStaticCompressed(target, enc) {
  const s = await boot(target, 'static-br')
  try {
    const r = await rawGet(s.port, '/app.css', { 'accept-encoding': enc })
    assert.equal(r.status, 200)
    assert.equal(r.headers['content-encoding'], enc)
    assert.match(String(r.headers.vary ?? ''), /accept-encoding/i)
    const decoded = enc === 'br' ? zlib.brotliDecompressSync(r.body) : zlib.gunzipSync(r.body)
    assert.ok(decoded.equals(PUBLIC_CSS), `${target} ${enc} decoded body mismatch`)
  } finally {
    await s.stop()
  }
}

async function testJsonPost(target) {
  const s = await boot(target, 'json-post')
  try {
    const valid = JSON.stringify({ user: { id: 42, name: 'Ada' }, items: [1, 2, 3, 4, 5, 6, 7, 8] })
    const r1 = await postOrder(s.base, valid, { origin: 'https://app.example' })
    const b1 = await r1.json()
    const r2 = await postOrder(s.base, valid)
    const b2 = await r2.json()
    assert.equal(r1.status, 201)
    assert.ok(r1.headers.get('access-control-allow-origin'))
    assert.deepEqual([b1.user, b1.total], ['Ada', 36])
    assert.ok(b2.id > b1.id)
    const bad = [
      '{"user":{"id":1.5,"name":"Ada"},"items":[1]}',
      '{"user":{"id":1,"name":""},"items":[1]}',
      '{"user":{"id":1,"name":"Ada"},"items":[]}',
      '{"user":{"id":1,"name":"Ada"},"items":["a"]}',
    ]
    for (const payload of bad) {
      const res = await postOrder(s.base, payload)
      const errBody = await res.json()
      assert.equal(res.status, 400)
      assert.equal(typeof errBody.error, 'string')
      assert.ok(errBody.error.length > 0)
    }
  } finally {
    await s.stop()
  }
}

async function testApi(target) {
  const s = await boot(target, 'api')
  try {
    const r = await rawGet(s.port, '/api/items/7', {
      origin: 'https://app.example',
      'accept-encoding': 'gzip',
    })
    assert.equal(r.status, 200)
    assert.ok(r.headers['access-control-allow-origin'])
    assert.equal(r.headers['content-encoding'], 'gzip')
    assert.match(String(r.headers.vary ?? ''), /accept-encoding/i)
    const body = JSON.parse(zlib.gunzipSync(r.body).toString('utf8'))
    assert.equal(body.id, '7')
    assert.equal(body.items.length, 40)
    assert.deepEqual(body.items[0], { id: 0, name: 'item-0', price: 0, tags: ['a', 'b'] })
  } finally {
    await s.stop()
  }
}

async function testDynamic(target, enc) {
  const s = await boot(target, `dynamic-${enc}`)
  try {
    const get = async (id) => {
      const r = await rawGet(s.port, `/dyn/${id}`, { 'accept-encoding': enc })
      assert.equal(r.status, 200)
      assert.equal(r.headers['content-encoding'], enc)
      assert.match(String(r.headers.vary ?? ''), /accept-encoding/i)
      const raw = enc === 'br' ? zlib.brotliDecompressSync(r.body) : zlib.gunzipSync(r.body)
      assert.ok(raw.length >= 16 * 1024 && raw.length <= 32 * 1024, `${target} body is ${raw.length} bytes`)
      return JSON.parse(raw.toString('utf8'))
    }
    const a = await get('7')
    const b = await get('8')
    assert.deepEqual([a.id, b.id], ['7', '8'])
    assert.ok(b.n > a.n)
    assert.equal(a.rows.length, 300)
    assert.notEqual(a.rows[0].name, b.rows[0].name) // the rows carry :id and the hit counter
  } finally {
    await s.stop()
  }
}

for (const target of TARGETS) {
  describe(`fairness: ${target}`, () => {
    test('hello: parses :id and ?q with strictly increasing n', () => testHello(target))
    test('routes-1000: serves 1000 parametrized routes and 404s miss', () => testRoutes1000(target))
    test('hello-pure: parses :id and ?q with a random n', () => testHelloPure(target))
    test('routes-pure: serves 1000 closure-free routes with a random n and 404s miss', () => testRoutesPure(target))
    test('realistic-stack: security headers, cors, cookie sid, 40 items, increasing n', () =>
      testRealisticStack(target))
    test('static-br: serves br matching bench/public/app.css byte-for-byte', () => testStaticCompressed(target, 'br'))
    test('static-gzip: serves gzip matching bench/public/app.css byte-for-byte', () =>
      testStaticCompressed(target, 'gzip'))
    test('json-post: 201 valid + increasing id + 400 invalid schema', () => testJsonPost(target))
    test('api: cors + gzip + 40-item JSON', () => testApi(target))
    test('dynamic-gzip: fresh 16-32 KB body per request, gzip', () => testDynamic(target, 'gzip'))
    test('dynamic-br: fresh 16-32 KB body per request, br', () => testDynamic(target, 'br'))
  })
}

async function bootTls(target, proto) {
  const port = await freePort()
  const env = { ...process.env, PORT: String(port), TARGET: target, PROTO: proto, TLS_CERT: certFile, TLS_KEY: keyFile }
  if (addonPath) env.NAPI_RS_NATIVE_LIBRARY_PATH = addonPath
  const cmd = target === 'go' ? goBin : process.execPath
  const args = target === 'go' ? ['tls'] : [TLS_APP]
  const child = spawn(cmd, args, { cwd: ROOT, env })
  children.add(child)
  let errOut = ''
  child.stderr.on('data', (d) => {
    errOut += d
  })
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => d.toString().includes('ready') && resolve())
    child.once('exit', (code) => reject(new Error(`${target} tls-${proto} exited (${code}): ${errOut}`)))
  })
  return {
    port,
    stop: async () => {
      children.delete(child)
      await stopChild(child)
    },
  }
}

const httpsJson = (port, reqPath) =>
  new Promise((resolve, reject) => {
    const req = https.request({ host: '127.0.0.1', port, path: reqPath, ca: tlsCa, servername: 'localhost' }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }))
    })
    req.on('error', reject)
    req.end()
  })

const h2Json = (client, reqPath) =>
  new Promise((resolve, reject) => {
    const req = client.request({ ':path': reqPath })
    const chunks = []
    let status = 0
    req.on('response', (h) => {
      status = Number(h[':status'])
    })
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => resolve({ status, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }))
    req.on('error', reject)
    req.end()
  })

async function testTls(target, proto) {
  const s = await bootTls(target, proto)
  try {
    if (proto === 'h1') {
      const a = await httpsJson(s.port, '/users/42?q=x')
      const b = await httpsJson(s.port, '/users/43?q=y')
      assert.deepEqual([a.status, a.body.id, a.body.q, b.status, b.body.id, b.body.q], [200, '42', 'x', 200, '43', 'y'])
      assert.ok(b.body.n > a.body.n)
      return
    }
    const client = http2.connect(`https://127.0.0.1:${s.port}`, { ca: tlsCa, servername: 'localhost' })
    try {
      const a = await h2Json(client, '/users/42?q=x')
      const b = await h2Json(client, '/users/43?q=y')
      assert.deepEqual([a.status, a.body.id, a.body.q, b.status, b.body.id, b.body.q], [200, '42', 'x', 200, '43', 'y'])
      assert.ok(b.body.n > a.body.n)
    } finally {
      client.close()
    }
  } finally {
    await s.stop()
  }
}

for (const target of TLS_TARGETS) {
  describe(`fairness tls: ${target}`, () => {
    test('tls-h1: HTTPS/1.1 parses :id and ?q with strictly increasing n', () => testTls(target, 'h1'))
    // fulmine runs on uWebSockets.js, which has no HTTP/2.
    test('tls-h2: HTTP/2 ALPN parses :id and ?q with strictly increasing n', { skip: target === 'fulmine' }, () =>
      testTls(target, 'h2'),
    )
  })
}
