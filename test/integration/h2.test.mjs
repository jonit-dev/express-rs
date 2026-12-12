// PRD-RX-12 AC-3 & AC-4: HTTP/2 over TLS concurrency, SSE, 100 MiB streaming, RST_STREAM, GOAWAY, header stripping.
import assert from 'node:assert/strict'
import http2 from 'node:http2'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'
import { createTestCerts } from './_certs.mjs'
import { hostLag, runqueueWaitMs } from './_lag.mjs'
import { express, isExpress } from './_target.mjs'

const c = createTestCerts()
const skip = isExpress

function startH2(app) {
  return new Promise((resolve, reject) => {
    const server = app.listen({ port: 0, host: '127.0.0.1', tls: { cert: c.cert, key: c.ecPkcs8Key } }, (err) =>
      err ? reject(err) : resolve(server),
    )
  })
}

function connectH2(port) {
  return new Promise((resolve, reject) => {
    const client = http2.connect(`https://localhost:${port}`, { ca: c.ca })
    client.once('connect', () => resolve(client))
    client.once('error', reject)
  })
}

function h2Request(client, headers, body = null) {
  return new Promise((resolve, reject) => {
    const reqHeaders =
      body !== null && headers['content-length'] === undefined
        ? { ...headers, 'content-length': String(Buffer.byteLength(body)) }
        : headers
    const req = client.request(reqHeaders)
    const chunks = []
    let respHeaders
    req.on('response', (h) => (respHeaders = h))
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => resolve({ headers: respHeaders, body: Buffer.concat(chunks) }))
    req.on('error', reject)
    if (body !== null) req.end(body)
    else req.end()
  })
}

test('HTTP/2 strips HTTP/1.1 connection-specific headers on buffered and streamed responses', { skip }, async () => {
  const app = express()
  app.use((req, res, next) => {
    res.setHeader('Connection', 'keep-alive, x-custom-hop')
    res.setHeader('x-custom-hop', 'drop-me')
    res.setHeader('Keep-Alive', 'timeout=5')
    res.setHeader('Proxy-Connection', 'keep-alive')
    res.setHeader('Upgrade', 'websocket')
    res.setHeader('Transfer-Encoding', 'chunked')
    next()
  })
  app.get('/buf', (req, res) =>
    res.json({
      ver: req.httpVersion,
      major: req.httpVersionMajor,
      minor: req.httpVersionMinor,
      host: req.hostname,
      hdr: req.headers.host,
      raw: req.rawHeaders,
    }),
  )
  app.get('/stream', async (req, res) => {
    res.setHeader('content-type', 'text/plain')
    res.flushHeaders()
    res.write(`host=${req.headers.host};keys=${Object.keys(req.headers).includes('host')};`)
    await sleep(10)
    res.end(`raw=${req.rawHeaders.includes('host')}`)
  })
  const server = await startH2(app)
  const client = await connectH2(server.address().port)
  try {
    const buf = await h2Request(client, { ':path': '/buf' })
    assert.equal(buf.headers[':status'], 200)
    for (const h of ['connection', 'keep-alive', 'proxy-connection', 'upgrade', 'transfer-encoding', 'x-custom-hop']) {
      assert.equal(buf.headers[h], undefined, `${h} stripped on buffered reply`)
    }
    const body = JSON.parse(buf.body.toString())
    assert.equal(body.ver, '2.0')
    assert.equal(body.major, 2)
    assert.equal(body.minor, 0)
    assert.equal(body.host, 'localhost')
    assert.ok(body.hdr?.startsWith('localhost:'))
    assert.ok(body.raw?.includes('host'))

    const stream = await h2Request(client, { ':path': '/stream' })
    assert.equal(stream.headers[':status'], 200)
    assert.equal(stream.headers.connection, undefined)
    assert.match(stream.body.toString(), /^host=localhost:\d+;keys=true;raw=true$/)
  } finally {
    client.close()
    await new Promise((r) => server.close(r))
  }
})

test('AC-3: 100 concurrent h2 streams on one connection including SSE and a 100 MiB download complete', {
  skip,
}, async () => {
  const TOTAL_BYTES = 100 * 1024 * 1024
  const CHUNK = Buffer.alloc(64 * 1024, 0x61)
  const app = express()
  app.use(express.json())
  app.post('/echo/:id', (req, res) => res.json({ id: Number(req.params.id), n: req.body.n }))
  app.get('/sse', async (req, res) => {
    res.setHeader('content-type', 'text/event-stream')
    res.flushHeaders()
    for (let i = 0; i < 4; i++) {
      await sleep(15)
      res.write(`data: ${i}\n\n`)
    }
    res.end()
  })
  app.get('/big', (req, res) => {
    let sent = 0
    res.setHeader('content-type', 'application/octet-stream')
    res.setHeader('content-length', String(TOTAL_BYTES))
    const pump = () => {
      while (sent < TOTAL_BYTES && !res.destroyed) {
        const piece = TOTAL_BYTES - sent >= CHUNK.length ? CHUNK : CHUNK.subarray(0, TOTAL_BYTES - sent)
        sent += piece.length
        if (!res.write(piece)) return res.once('drain', pump)
      }
      if (sent === TOTAL_BYTES) res.end()
    }
    pump()
  })

  const server = await startH2(app)
  const client = await connectH2(server.address().port)
  try {
    const bigPromise = new Promise((resolve, reject) => {
      const req = client.request({ ':path': '/big' })
      let bytes = 0
      req.on('data', (d) => (bytes += d.length))
      req.on('end', () => resolve(bytes))
      req.on('error', reject)
      req.end()
    })
    const ssePromise = h2Request(client, { ':path': '/sse' })
    const echoPromises = Array.from({ length: 98 }, (_, i) =>
      h2Request(
        client,
        { ':method': 'POST', ':path': `/echo/${i}`, 'content-type': 'application/json' },
        JSON.stringify({ n: i * 2 }),
      ).then((r) => ({ i, status: r.headers[':status'], data: JSON.parse(r.body.toString()) })),
    )
    const [bigBytes, sse, echoes] = await Promise.all([bigPromise, ssePromise, Promise.all(echoPromises)])
    assert.equal(bigBytes, TOTAL_BYTES)
    assert.equal(sse.headers[':status'], 200)
    assert.equal(sse.body.toString(), 'data: 0\n\ndata: 1\n\ndata: 2\n\ndata: 3\n\n')
    for (const e of echoes) {
      assert.equal(e.status, 200)
      assert.deepEqual(e.data, { id: e.i, n: e.i * 2 })
    }
  } finally {
    client.close()
    await new Promise((r) => server.close(r))
  }
})

test('AC-3: RST_STREAM fires disconnect on the aborted stream while sibling h2 streams continue', {
  skip,
}, async () => {
  const events = []
  let closedAt = 0
  let flags = null
  const app = express()
  app.get('/slow', (req, res) => {
    req.on('aborted', () => events.push('req aborted'))
    res.on('close', () => {
      closedAt = performance.now()
      events.push('res close')
      flags = { writableFinished: res.writableFinished, reqAborted: req.aborted, reqDestroyed: req.destroyed }
    })
    req.on('close', () => events.push('req close'))
  })
  app.get('/ok', (req, res) => res.send('still-alive'))

  const server = await startH2(app)
  const client = await connectH2(server.address().port)
  try {
    const stream = client.request({ ':path': '/slow' })
    stream.on('error', () => {})
    stream.end()
    await sleep(50)
    const resetAt = performance.now()
    stream.close(http2.constants.NGHTTP2_CANCEL)
    await sleep(150)
    assert.ok(closedAt > 0 && closedAt - resetAt < 100, 'RST_STREAM fired res close quickly')
    assert.deepEqual(events, ['req aborted', 'res close', 'req close'])
    assert.deepEqual(flags, { writableFinished: false, reqAborted: true, reqDestroyed: true })

    const sibling = await h2Request(client, { ':path': '/ok' })
    assert.equal(sibling.headers[':status'], 200)
    assert.equal(sibling.body.toString(), 'still-alive')
  } finally {
    client.close()
    await new Promise((r) => server.close(r))
  }
})

test('HTTP/2 streaming upload without content-length completes cleanly', { skip }, async () => {
  const app = express()
  app.post('/upload', async (req, res) => {
    let total = 0
    for await (const chunk of req) total += chunk.length
    res.json({ total })
  })
  const server = await startH2(app)
  const client = await connectH2(server.address().port)
  try {
    const payload = Buffer.alloc(256 * 1024, 0x7a)
    const res = await new Promise((resolve, reject) => {
      const req = client.request({ ':method': 'POST', ':path': '/upload' })
      const chunks = []
      let headers
      req.on('response', (h) => (headers = h))
      req.on('data', (d) => chunks.push(d))
      req.on('end', () => resolve({ headers, body: Buffer.concat(chunks) }))
      req.on('error', reject)
      req.write(payload.subarray(0, 64 * 1024))
      req.end(payload.subarray(64 * 1024))
    })
    assert.equal(res.headers[':status'], 200)
    assert.deepEqual(JSON.parse(res.body.toString()), { total: payload.length })
  } finally {
    client.close()
    await new Promise((r) => server.close(r))
  }
})

test('AC-4: server.close() sends GOAWAY, rejects new streams, and lets in-flight h2 streams finish', {
  skip,
}, async () => {
  let goawaySeen = false
  let endedBeforeGoaway = null
  let endedAt = 0
  let started
  const handlerRan = new Promise((resolve) => (started = resolve))
  let onGoaway
  const goawayGate = new Promise((resolve) => (onGoaway = resolve))
  const app = express()
  app.get('/slow', async (req, res) => {
    res.setHeader('content-type', 'text/plain')
    res.write('first-')
    started() // close() must see the stream in flight, whatever the host load did to the client
    // The response ends only after the client saw GOAWAY: a GOAWAY that waits for the drain never comes in time.
    await Promise.race([goawayGate, sleep(5000)])
    endedBeforeGoaway = !goawaySeen
    endedAt = performance.now()
    res.end('second')
  })
  const server = await startH2(app)
  const client = await connectH2(server.address().port)
  client.on('goaway', () => {
    goawaySeen = true
    onGoaway()
  })
  try {
    const inflight = h2Request(client, { ':path': '/slow' })
    await handlerRan
    let closedAt = 0
    const t0 = performance.now()
    const wait0 = runqueueWaitMs()
    const closed = new Promise((resolve) =>
      server.close(() => {
        closedAt = performance.now()
        resolve()
      }),
    )
    // Time spent waiting for a CPU is host load; a real blocking wait (sleep, join, condvar) stays in the number.
    const wait1 = runqueueWaitMs()
    const took = performance.now() - t0 - (wait1 - wait0)
    assert.ok(took < 20, `close() blocked ${took.toFixed(1)} ms`)
    for (let i = 0; i < 500 && !goawaySeen; i++) await sleep(10)
    assert.equal(goawaySeen, true, 'client received HTTP/2 GOAWAY')
    await assert.rejects(h2Request(client, { ':path': '/slow' }))
    const res = await inflight
    assert.equal(res.headers[':status'], 200)
    assert.equal(res.body.toString(), 'first-second')
    assert.equal(endedBeforeGoaway, false, 'GOAWAY arrived while the in-flight response was still open')
    await closed
    assert.ok(closedAt >= endedAt, 'close callback fired after the handler ended the in-flight h2 stream')
  } finally {
    client.close()
  }
})

test('native cors, compression, and static work over TLS HTTP/2', { skip }, async () => {
  const pub = fileURLToPath(new URL('../native/fixtures/public', import.meta.url))
  const app = express()
  app.use(express.cors())
  app.use(express.compression({ threshold: 10 }))
  app.use(express.static(pub))
  app.get('/api', (req, res) => res.json({ msg: 'hello-http2-compressed-payload' }))

  const server = await startH2(app)
  const client = await connectH2(server.address().port)
  try {
    const api = await h2Request(client, {
      ':path': '/api',
      origin: 'https://app.example',
      'accept-encoding': 'gzip',
    })
    assert.equal(api.headers[':status'], 200)
    assert.equal(api.headers['content-encoding'], 'gzip')
    assert.equal(api.headers['access-control-allow-origin'], '*')
    assert.deepEqual(JSON.parse(zlib.gunzipSync(api.body).toString()), { msg: 'hello-http2-compressed-payload' })

    const st = await h2Request(client, { ':path': '/hello.txt', 'accept-encoding': 'identity' })
    assert.equal(st.headers[':status'], 200)
    assert.match(st.body.toString(), /hello/i)
  } finally {
    client.close()
    await new Promise((r) => server.close(r))
  }
})

test('RST_STREAM mid-stream and mid-upload fire disconnect cleanly on single h2 stream', { skip }, async () => {
  let sseClosed = false
  let lateWrite = null
  let uploadErr = null
  const app = express()
  app.get('/sse', (req, res) => {
    res.setHeader('content-type', 'text/event-stream')
    res.on('close', () => {
      sseClosed = true
      lateWrite = res.write('data: late\n\n')
    })
    res.write('data: first\n\n')
  })
  app.post('/up', (req, res) => {
    req.on('error', (e) => {
      uploadErr = e.code
    })
    req.resume()
  })

  const server = await startH2(app)
  const client = await connectH2(server.address().port)
  try {
    const sse = client.request({ ':path': '/sse' })
    sse.on('error', () => {})
    await new Promise((resolve) => sse.once('data', resolve))
    sse.close(http2.constants.NGHTTP2_CANCEL)

    const up = client.request({ ':method': 'POST', ':path': '/up', 'content-length': '100000' })
    up.on('error', () => {})
    up.write('partial-body')
    await sleep(40)
    up.close(http2.constants.NGHTTP2_CANCEL)

    await sleep(150)
    assert.equal(sseClosed, true)
    assert.equal(lateWrite, false)
    assert.equal(uploadErr, 'ECONNRESET')
  } finally {
    client.close()
    await new Promise((r) => server.close(r))
  }
})

test('keepAliveTimeout sends GOAWAY and closes idle HTTP/2 session cleanly', { skip }, async () => {
  const app = express()
  app.get('/', (req, res) => res.send('ok'))
  const server = await startH2(app)
  server.keepAliveTimeout = 250
  server.keepAliveTimeoutBuffer = 0
  const lag = await hostLag()
  const client = await connectH2(server.address().port)
  let goaway = false
  client.on('goaway', () => {
    goaway = true
  })
  try {
    const r = await h2Request(client, { ':path': '/' })
    assert.equal(r.body.toString(), 'ok')
    const t0 = performance.now()
    await new Promise((resolve) => client.once('close', resolve))
    const ms = performance.now() - t0
    assert.equal(goaway, true)
    // The timeout is 250 ms: never early, and late only by the scheduler pause (two wake-ups) seen in the same window.
    const pause = lag.gap(performance.timeOrigin + t0, performance.timeOrigin + performance.now())
    assert.ok(
      ms >= 150 && ms <= 500 + 2 * pause,
      `idle h2 session closed after ${ms.toFixed(0)} ms (host pause ${pause.toFixed(0)} ms)`,
    )
  } finally {
    lag.stop()
    client.close()
    await new Promise((r) => server.close(r))
  }
})

test('HTTP/2 uses the normal response lifecycle with cookie and combined log adapters', { skip }, async (t) => {
  const lines = []
  const app = express()
  app.use(express.cookieParser())
  app.use(express.accessLog('combined', { stream: { write: (line) => lines.push(line) } }))
  app.get('/who', (req, res) => res.json({ sid: req.cookies.sid }))
  const server = await startH2(app)
  const client = await connectH2(server.address().port)
  t.after(() => {
    client.close()
    server.close()
  })
  const { body, headers } = await h2Request(client, { ':path': '/who', cookie: 'sid=ok' })
  assert.equal(headers[':status'], 200)
  assert.deepEqual(JSON.parse(body.toString()), { sid: 'ok' })
  assert.equal(lines.length, 1)
  assert.match(lines[0], /"GET \/who HTTP\/2.0" 200 12 /)
})
