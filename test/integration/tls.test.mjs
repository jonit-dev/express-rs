// PRD-RX-12 AC-1 & AC-2: native TLS (rustls) listener, cert/key/passphrase/mTLS validation, and stalled handshakes.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import https from 'node:https'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { createTestCerts } from './_certs.mjs'
import { express, isExpress } from './_target.mjs'

const execFileAsync = promisify(execFile)
const c = createTestCerts()

function listenTls(app, tls, port = 0, host = '127.0.0.1') {
  if (isExpress) {
    const server = https.createServer(tls, app)
    return new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, () => resolve(server))
    })
  }
  return new Promise((resolve, reject) => {
    const server = app.listen({ port, host, tls }, (err) => (err ? reject(err) : resolve(server)))
  })
}

function httpsGet(port, pathname, opts = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get({ host: '127.0.0.1', port, path: pathname, ca: c.ca, agent: false, ...opts }, (res) => {
      let body = ''
      res.on('data', (d) => (body += d))
      res.on('end', () => resolve({ status: res.statusCode, body, res }))
    })
    req.on('error', reject)
  })
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()))
}

function makeInfoApp() {
  const app = express()
  app.get('/info', (req, res) =>
    res.json({
      encrypted: req.socket.encrypted,
      protocol: req.protocol,
      secure: req.secure,
      httpVersion: req.httpVersion,
      hostname: req.hostname,
    }),
  )
  return app
}

test('AC-1: serves HTTPS over TLS 1.2 and TLS 1.3 with req.socket.encrypted/protocol/secure', async () => {
  const server = await listenTls(makeInfoApp(), { key: c.ecPkcs8Key, cert: c.cert })
  try {
    const { port } = server.address()
    for (const ver of ['TLSv1.2', 'TLSv1.3']) {
      const r = await httpsGet(port, '/info', { minVersion: ver, maxVersion: ver })
      assert.equal(r.status, 200, ver)
      assert.deepEqual(
        JSON.parse(r.body),
        { encrypted: true, protocol: 'https', secure: true, httpVersion: '1.1', hostname: '127.0.0.1' },
        ver,
      )
    }
  } finally {
    await closeServer(server)
  }
})

test('AC-1: supports cert chains, PKCS#8, RSA PKCS#1, EC SEC1, Buffer inputs, and encrypted keys with passphrase', async () => {
  const cases = [
    ['cert chain string', { cert: c.chainPem, key: c.ecPkcs8Key }],
    ['Buffer cert chain + Buffer key', { cert: Buffer.from(c.chainPem), key: Buffer.from(c.ecPkcs8Key) }],
    ['EC SEC1 key', { cert: c.cert, key: c.ecSec1Key }],
    ['RSA PKCS#1 key', { cert: c.rsaCert, key: c.rsaPkcs1Key }],
    ['RSA PKCS#8 key', { cert: c.rsaCert, key: c.rsaPkcs8Key }],
    ['encrypted PKCS#8 key + passphrase', { cert: c.cert, key: c.ecEncryptedKey, passphrase: c.passphrase }],
    ...(!isExpress
      ? [
          [
            'encrypted PKCS#8 key + Buffer passphrase',
            { cert: c.cert, key: c.ecEncryptedKey, passphrase: Buffer.from(c.passphrase) },
          ],
        ]
      : []),
    [
      'encrypted RSA PKCS#1 key + passphrase',
      { cert: c.rsaCert, key: c.rsaEncryptedPkcs1Key, passphrase: c.passphrase },
    ],
  ]
  for (const [label, tls] of cases) {
    const server = await listenTls(makeInfoApp(), tls)
    try {
      const r = await httpsGet(server.address().port, '/info').catch((e) => {
        throw new Error(`${label}: ${e.message}`, { cause: e })
      })
      assert.equal(r.status, 200, label)
      assert.equal(JSON.parse(r.body).protocol, 'https', label)
    } finally {
      await closeServer(server)
    }
  }
})

test('AC-1: curl --cacert gets 200 over HTTP/1.1 and HTTP/2 (ALPN h2)', { skip: isExpress }, async (t) => {
  let curlVer
  try {
    curlVer = (await execFileAsync('curl', ['--version'])).stdout
  } catch {
    return t.skip('curl is not installed')
  }
  if (!/HTTP2/.test(curlVer)) return t.skip('curl does not support HTTP/2')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rx12-curl-'))
  const caFile = path.join(tmp, 'ca.pem')
  fs.writeFileSync(caFile, c.ca)
  const server = await listenTls(makeInfoApp(), { cert: c.cert, key: c.ecPkcs8Key })
  try {
    const { port } = server.address()
    for (const [flag, wantCurlVer, wantReqVer] of [
      ['--http1.1', '1.1', '1.1'],
      ['--http2', '2', '2.0'],
    ]) {
      const { stdout } = await execFileAsync('curl', [
        '-sS',
        '--cacert',
        caFile,
        flag,
        '-w',
        '\n%{http_code} %{http_version}',
        `https://localhost:${port}/info`,
      ])
      const [body, meta] = stdout.trim().split('\n')
      assert.equal(meta, `200 ${wantCurlVer}`, flag)
      assert.deepEqual(JSON.parse(body), {
        encrypted: true,
        protocol: 'https',
        secure: true,
        httpVersion: wantReqVer,
        hostname: 'localhost',
      })
    }
  } finally {
    await closeServer(server)
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('TLS always selects Tokio lane and supports app.listen({ tls }) overloads', { skip: isExpress }, async () => {
  const app = makeInfoApp()
  app[Symbol.for('express-rs.lane')] = 'uv'
  const server = await new Promise((resolve, reject) => {
    const s = app.listen({ tls: { cert: c.cert, key: c.ecPkcs8Key } }, (err) => (err ? reject(err) : resolve(s)))
  })
  try {
    assert.equal(server._native.constructor.name, 'RustServer')
    const r = await httpsGet(server.address().port, '/info')
    assert.equal(r.status, 200)
    assert.equal(JSON.parse(r.body).protocol, 'https')
  } finally {
    await closeServer(server)
  }
  const app2 = makeInfoApp()
  const server2 = await new Promise((resolve, reject) => {
    const s = app2.listen(0, '127.0.0.1', { tls: { cert: c.cert, key: c.ecPkcs8Key } }, (err) =>
      err ? reject(err) : resolve(s),
    )
  })
  try {
    const r = await httpsGet(server2.address().port, '/info')
    assert.equal(r.status, 200)
  } finally {
    await closeServer(server2)
  }
})

test('trust proxy works with TLS req.protocol and req.secure like Express', async () => {
  const app = express()
  app.set('trust proxy', true)
  app.get('/', (req, res) => res.json({ protocol: req.protocol, secure: req.secure }))
  const server = await listenTls(app, { cert: c.cert, key: c.ecPkcs8Key })
  try {
    const { port } = server.address()
    const direct = await httpsGet(port, '/')
    assert.deepEqual(JSON.parse(direct.body), { protocol: 'https', secure: true })
    const proxied = await httpsGet(port, '/', { headers: { 'x-forwarded-proto': 'http' } })
    assert.deepEqual(JSON.parse(proxied.body), { protocol: 'http', secure: false })
  } finally {
    await closeServer(server)
  }
})

test('AC-2: bad cert, wrong passphrase, missing key/cert, and key/cert mismatch emit error without panic', {
  skip: isExpress,
}, async () => {
  const badConfigs = [
    ['null tls', null],
    ['array tls', []],
    ['non-PEM cert type', { cert: 123, key: c.ecPkcs8Key }],
    ['non-string passphrase', { cert: c.cert, key: c.ecPkcs8Key, passphrase: 123 }],
    ['missing cert', { key: c.ecPkcs8Key }],
    ['missing key', { cert: c.cert }],
    ['malformed cert text', { cert: 'not a cert', key: c.ecPkcs8Key }],
    [
      'malformed cert DER',
      { cert: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n', key: c.ecPkcs8Key },
    ],
    ['malformed key text', { cert: c.cert, key: 'not a key' }],
    ['malformed key DER', { cert: c.cert, key: '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n' }],
    ['wrong passphrase', { cert: c.cert, key: c.ecEncryptedKey, passphrase: 'wrong' }],
    ['missing passphrase', { cert: c.cert, key: c.ecEncryptedKey }],
    ['mismatched key and cert', { cert: c.cert, key: c.rsaPkcs8Key }],
    ['requestCert without ca', { cert: c.cert, key: c.ecPkcs8Key, requestCert: true }],
  ]
  for (const [label, tls] of badConfigs) {
    const app = makeInfoApp()
    const server = app.listen({ port: 0, host: '127.0.0.1', tls })
    const err = await new Promise((resolve) => server.once('error', resolve))
    assert.ok(err instanceof Error, `${label}: emitted Error`)
    assert.ok(err.message.length > 0, `${label}: non-empty message`)
    assert.equal(server.listening, false, `${label}: server not listening`)
  }
})

test('mTLS with ca + requestCert accepts trusted client cert and rejects missing or untrusted certs', async () => {
  const server = await listenTls(makeInfoApp(), { cert: c.cert, key: c.ecPkcs8Key, ca: c.ca, requestCert: true })
  try {
    const { port } = server.address()
    const ok = await httpsGet(port, '/info', { cert: c.clientCert, key: c.clientKey })
    assert.equal(ok.status, 200)
    await assert.rejects(httpsGet(port, '/info'))
    await assert.rejects(httpsGet(port, '/info', { cert: c.rogueCert, key: c.rogueKey }))
    const after = await httpsGet(port, '/info', { cert: c.clientCert, key: c.clientKey })
    assert.equal(after.status, 200)
  } finally {
    await closeServer(server)
  }
})

test('stalled TLS handshake does not block other clients and completes server.close() promptly', {
  skip: isExpress,
}, async () => {
  const server = await listenTls(makeInfoApp(), { cert: c.cert, key: c.ecPkcs8Key })
  const { port } = server.address()
  const stalled = net.connect(port, '127.0.0.1')
  stalled.on('error', () => {})
  const partial = net.connect(port, '127.0.0.1', () => partial.write(Buffer.from([0x16, 0x03, 0x01])))
  partial.on('error', () => {})
  try {
    await sleep(30)
    const ok = await httpsGet(port, '/info')
    assert.equal(ok.status, 200)
    const t0 = performance.now()
    await closeServer(server)
    assert.ok(performance.now() - t0 < 500, 'close() completed promptly despite stalled TLS clients')
  } finally {
    stalled.destroy()
    partial.destroy()
  }
})

test('headersTimeout closes a stalled TLS handshake on time', { skip: isExpress }, async () => {
  const server = await listenTls(makeInfoApp(), { cert: c.cert, key: c.ecPkcs8Key })
  server.headersTimeout = 250
  const sock = net.connect(server.address().port, '127.0.0.1')
  sock.on('error', () => {})
  try {
    const t0 = performance.now()
    await new Promise((resolve) => sock.once('close', resolve))
    const ms = performance.now() - t0
    assert.ok(ms >= 150 && ms <= (process.env.CI ? 1000 : 500), `stalled TLS closed after ${ms.toFixed(0)} ms`)
  } finally {
    sock.destroy()
    await closeServer(server)
  }
})

test('EADDRINUSE sets err.code on both plain and TLS listen', async () => {
  const blocker = await new Promise((resolve) => {
    const app = express()
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv))
  })
  const busyPort = blocker.address().port
  try {
    const plainErr = await new Promise((resolve) => {
      const s = express().listen(busyPort, '127.0.0.1')
      s.once('error', resolve)
    })
    assert.equal(plainErr.code, 'EADDRINUSE')

    if (!isExpress) {
      const tlsErr = await new Promise((resolve) => {
        const s = express().listen({ port: busyPort, host: '127.0.0.1', tls: { cert: c.cert, key: c.ecPkcs8Key } })
        s.once('error', resolve)
      })
      assert.equal(tlsErr.code, 'EADDRINUSE')
    }
  } finally {
    await closeServer(blocker)
  }
})

test('minVersion and maxVersion limit the protocol versions the server accepts', async () => {
  const cases = [
    ['TLSv1.3 only', { minVersion: 'TLSv1.3' }, { ok: ['TLSv1.3'], refused: ['TLSv1.2'] }],
    ['TLSv1.2 only', { maxVersion: 'TLSv1.2' }, { ok: ['TLSv1.2'], refused: ['TLSv1.3'] }],
    ['both versions', { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.3' }, { ok: ['TLSv1.2', 'TLSv1.3'], refused: [] }],
  ]
  for (const [label, opts, { ok, refused }] of cases) {
    const server = await listenTls(makeInfoApp(), { key: c.ecPkcs8Key, cert: c.cert, ...opts })
    try {
      const { port } = server.address()
      for (const ver of ok) {
        const r = await httpsGet(port, '/info', { minVersion: ver, maxVersion: ver })
        assert.equal(r.status, 200, `${label}: ${ver}`)
      }
      for (const ver of refused) {
        await assert.rejects(httpsGet(port, '/info', { minVersion: ver, maxVersion: ver }), `${label}: ${ver} refused`)
      }
    } finally {
      await closeServer(server)
    }
  }
})

test('TLS options the native listener cannot honor fail closed at listen time', { skip: isExpress }, async () => {
  const base = { cert: c.cert, key: c.ecPkcs8Key }
  const bad = [
    ['ciphers', { ...base, ciphers: 'TLS_AES_128_GCM_SHA256' }, /ciphers/],
    ['honorCipherOrder', { ...base, honorCipherOrder: true }, /honorCipherOrder/],
    ['pfx', { pfx: Buffer.alloc(1) }, /pfx/],
    [
      'rejectUnauthorized false with requestCert',
      { ...base, ca: c.ca, requestCert: true, rejectUnauthorized: false },
      /rejectUnauthorized/,
    ],
    ['maxVersion below TLSv1.2', { ...base, maxVersion: 'TLSv1.1' }, /maxVersion/],
    ['minVersion above maxVersion', { ...base, minVersion: 'TLSv1.3', maxVersion: 'TLSv1.2' }, /minVersion/],
    ['unknown version', { ...base, minVersion: 'TLSv9' }, /minVersion/],
  ]
  for (const [label, tls, re] of bad) {
    const server = express().listen({ port: 0, host: '127.0.0.1', tls })
    const err = await new Promise((resolve) => server.once('error', resolve))
    assert.match(err.message, re, label)
    assert.equal(server.listening, false, label)
  }
  const err = await new Promise((resolve) => {
    express()
      .listen({ port: 0, host: '127.0.0.1', tls: { ...base, ciphers: 'x' } })
      .once('error', resolve)
  })
  assert.equal(err.code, 'ERR_RX_UNSUPPORTED_TLS_OPTION')
  assert.match(err.message, /supported: .*minVersion/)
})

test('minVersion TLSv1 is raised to TLSv1.2 (rustls has no older version)', { skip: isExpress }, async () => {
  const server = await listenTls(makeInfoApp(), { key: c.ecPkcs8Key, cert: c.cert, minVersion: 'TLSv1' })
  try {
    const r = await httpsGet(server.address().port, '/info', { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' })
    assert.equal(r.status, 200)
  } finally {
    await closeServer(server)
  }
})

test('rejectUnauthorized false without requestCert changes nothing', async () => {
  const server = await listenTls(makeInfoApp(), { key: c.ecPkcs8Key, cert: c.cert, rejectUnauthorized: false })
  try {
    assert.equal((await httpsGet(server.address().port, '/info')).status, 200)
  } finally {
    await closeServer(server)
  }
})
