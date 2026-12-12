import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import http from 'node:http'
import { createRequire } from 'node:module'
import net from 'node:net'
import { Writable } from 'node:stream'
import { test } from 'node:test'
import { express, hasMiddlewareMetadata, isExpress, start } from './_target.mjs'

const require = createRequire(import.meta.url)
const cookies = isExpress ? require('cookie-parser') : express.cookieParser
const log = isExpress ? require('morgan') : express.accessLog

function stack(lines) {
  const app = express()
  app.use((isExpress ? require('helmet') : express.helmet)())
  app.use((isExpress ? require('cors') : express.cors)())
  app.use(cookies())
  app.use(express.json())
  app.use(log('combined', { stream: { write: (line) => lines.push(line.replace(/\[[^\]]+\]/, '[date]')) } }))
  return app
}

test('cookie objects are request local and preserve the package prototype and special names', async (t) => {
  const app = express()
  const parse = cookies()
  app.use((req, res, next) => {
    if (req.path === '/edited') req.headers.cookie = 'sid=edited'
    if (req.path === '/existing') req.cookies = { sid: 'existing' }
    next()
  })
  app.use(parse)
  app.use((req, res) => {
    const { cookies, secret, signedCookies } = req
    res.json({ cookies, bare: Object.getPrototypeOf(cookies) === null, secret, signedCookies })
    cookies.sid = 'mutated'
  })
  const { base, close } = await start(app)
  t.after(close)
  const read = async (path, cookie) => (await fetch(base + path, { headers: cookie ? { cookie } : {} })).json()
  assert.deepEqual(await read('/'), { bare: true, cookies: {}, signedCookies: {} })
  assert.deepEqual(await read('/', 'sid=a; sid=b; constructor=x; __proto__=z'), {
    bare: false,
    cookies: { sid: 'a', constructor: 'x' },
    signedCookies: {},
  })
  assert.deepEqual((await read('/', 'sid=%zz; q="hi"; j=j:%7B%22a%22%3A1%7D')).cookies, {
    sid: '%zz',
    q: 'hi',
    j: { a: 1 },
  })
  assert.deepEqual((await read('/edited', 'sid=a')).cookies, { sid: 'edited' })
  assert.deepEqual(await read('/existing'), { bare: false, cookies: { sid: 'existing' } })
})

test('combined log sees final status, bytes, original URL and escaped fields once per request', async (t) => {
  const lines = []
  const app = stack(lines)
  const stats = { calls: 0, skipped: 0 }
  app[Symbol.for('express-rs.pipelineStats')] = stats
  let hits = 0
  app.get('/items/:id', (req, res) => res.json({ id: req.params.id, sid: req.cookies.sid, n: ++hits }))
  app.get('/ignore', (_req, res) => res.send('é'))
  const { base, close } = await start(app)
  t.after(close)
  const headers = { cookie: 'sid=one; sid=two', 'user-agent': 'test', referer: 'http://example.org' }
  const path = '/items/7?q=1'
  const r = await fetch(base + path, { headers })
  assert.equal(r.headers.get('access-control-allow-origin'), '*')
  assert.ok(r.headers.has('content-security-policy') && r.headers.has('etag'))
  assert.equal(r.headers.has('x-powered-by'), false)
  const body = await r.text()
  assert.deepEqual(JSON.parse(body), { id: '7', sid: 'one', n: 1 })
  const size = Buffer.byteLength(body)
  await fetch(base + path, { method: 'HEAD', headers })
  const conditional = await fetch(base + path, {
    headers: { ...headers, 'if-none-match': '*', 'cache-control': 'max-age=0' },
  })
  assert.equal(conditional.status, 304)
  await (await fetch(`${base}/ignore`, { headers: { 'user-agent': 'a"b' } })).text()
  assert.equal(hits, 3)
  if (!isExpress) assert.equal(stats.stack, 1)
  const line = (method, status) =>
    `127.0.0.1 - - [date] "${method} ${path} HTTP/1.1" ${status} "http://example.org" "test"\n`
  assert.deepEqual(lines, [
    line('GET', `200 ${size}`),
    line('HEAD', `200 ${size}`),
    line('GET', '304 -'),
    '127.0.0.1 - - [date] "GET /ignore HTTP/1.1" 200 2 "-" "a\\"b"\n',
  ])
})

test('custom decoding and immediate or skipped logs use the npm callbacks', async (t) => {
  const app = express()
  const lines = []
  const stream = { write: (line) => lines.push(line) }
  app.use(cookies(['a', 'b'], { decode: (v) => v.toUpperCase() }))
  app.use(log(':method :status', { stream, immediate: true }))
  app.use(log('combined', { stream, skip: () => true }))
  app.get('/', (req, res) => res.json({ sid: req.cookies.sid, secret: req.secret }))
  const { base, close } = await start(app)
  t.after(close)
  assert.deepEqual(await (await fetch(base, { headers: { cookie: 'sid=abc' } })).json(), { sid: 'ABC', secret: 'a' })
  assert.deepEqual(lines, ['GET -\n'])
})

test('compact dispatch yields to late layer edits without repeating the handler', async (t) => {
  const lines = []
  const app = stack(lines)
  const stats = { calls: 0, skipped: 0 }
  app[Symbol.for('express-rs.pipelineStats')] = stats
  let hits = 0
  app.get('/items/:id', (req, res) => res.json({ n: ++hits, sid: req.cookies.sid }))
  const { base, close } = await start(app)
  t.after(close)
  const read = async (cookie) => (await fetch(`${base}/items/7`, { headers: { cookie } })).json()
  assert.deepEqual(await read('sid=foo'), { n: 1, sid: 'foo' })
  assert.deepEqual(await read('sid= j:123'), { n: 2, sid: 123 })
  const layer = app.router.stack[2]
  const parse = layer.handle
  layer.handle = (req, res, next) =>
    parse(req, res, () => {
      req.cookies.sid = 'edited'
      next()
    })
  assert.deepEqual(await read('sid=foo'), { n: 3, sid: 'edited' })
  assert.equal(lines.length, 3)
  if (!isExpress) {
    assert.equal(stats.stack, 1)
    assert.equal(stats.cookies, 1)
    assert.equal(stats.logs, 2)
  }
})

test('handler errors resume once with cookies, security headers and one final log', async (t) => {
  const lines = []
  const app = stack(lines)
  let calls = 0
  function fail() {
    calls++
    throw new Error('bad')
  }
  app.get('/error', (req, res) => res.json({ value: fail(req.cookies.sid) }))
  app.use((err, req, res, _next) => res.status(500).json({ sid: req.cookies.sid, message: err.message }))
  const { base, close } = await start(app)
  t.after(close)
  const res = await fetch(`${base}/error`, { headers: { cookie: 'sid=ok' } })
  assert.equal(res.status, 500)
  assert.ok(res.headers.has('content-security-policy'))
  assert.deepEqual(await res.json(), { sid: 'ok', message: 'bad' })
  assert.equal(calls, 1)
  assert.equal(lines.length, 1)
  assert.match(lines[0], /HTTP\/1.1" 500 /)
})

test('cookies and logging can run without header middleware or a body parser', async (t) => {
  const app = express()
  const stats = { calls: 0, skipped: 0 }
  const lines = []
  app[Symbol.for('express-rs.pipelineStats')] = stats
  app.use(cookies())
  app.use(log('combined', { stream: { write: (line) => lines.push(line) } }))
  app.get('/who', (req, res) => res.json({ sid: req.cookies.sid }))
  const { base, close } = await start(app)
  t.after(close)
  const response = await fetch(`${base}/who`, { headers: { cookie: 'sid=sam' } })
  assert.equal(response.headers.get('x-powered-by'), 'Express')
  assert.deepEqual(await response.json(), { sid: 'sam' })
  assert.equal(lines.length, 1)
  if (!isExpress) assert.equal(stats.stack, 1)
})

test('combined logs keep completion order and request context for interleaved streamed replies', async (t) => {
  const store = new AsyncLocalStorage()
  const app = express()
  const lines = []
  const stream = {
    write(line) {
      lines.push([store.getStore(), line])
      return false
    },
  }
  let release
  const wait = new Promise((resolve) => {
    release = resolve
  })
  let started
  const ready = new Promise((resolve) => {
    started = resolve
  })
  app.use((req, _res, next) => store.run(req.url, next))
  app.use(log('combined', { stream }))
  app.get('/first', async (_req, res) => {
    res.write('first')
    started()
    await wait
    res.end()
  })
  app.get('/second', (_req, res) => res.end('second'))
  const { base, close } = await start(app)
  t.after(close)
  const first = fetch(`${base}/first`).then((r) => r.text())
  await ready
  await (await fetch(`${base}/second`)).text()
  release()
  assert.equal(await first, 'first')
  assert.deepEqual(
    lines.map(([key]) => key),
    ['/second', '/first'],
  )
  assert.match(lines[1][1], /"GET \/first HTTP\/1.1" 200 - .*\n$/)
})

test('a disconnect before response headers logs once even with an incomplete upload', { timeout: 5000 }, async (t) => {
  const app = express()
  const lines = []
  let entered
  const ready = new Promise((resolve) => {
    entered = resolve
  })
  let done
  const logged = new Promise((resolve) => {
    done = resolve
  })
  app.use(
    log('combined', {
      stream: {
        write(line) {
          lines.push(line)
          done()
        },
      },
    }),
  )
  app.post('/abort', (req, _res) => {
    entered()
    req.resume()
  })
  const { base, close } = await start(app)
  const socket = net.connect(Number(new URL(base).port), '127.0.0.1')
  t.after(() => {
    socket.destroy()
    return close()
  })
  socket.write('POST /abort HTTP/1.1\r\nHost: x\r\nContent-Length: 10000\r\n\r\nhi')
  await ready
  socket.destroy()
  await logged
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(lines.length, 1)
  assert.match(lines[0], /"POST \/abort HTTP\/1.1" - - "-" "-"\n$/)
})

test('plain Node listeners and a replaced Morgan token retain the npm middleware', async (t) => {
  const app = stack([])
  const lines = []
  app.use(log('combined', { stream: { write: (line) => lines.push(line) } }))
  app.get('/', (req, res) => res.json({ sid: req.cookies.sid }))
  const morgan = require('morgan')
  const original = morgan['user-agent']
  t.after(() => {
    morgan['user-agent'] = original
  })
  morgan.token('user-agent', () => 'custom')
  const listener = http.createServer(app)
  await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve))
  t.after(() => listener.close())
  const r = await fetch(`http://127.0.0.1:${listener.address().port}/`, { headers: { cookie: 'sid=plain' } })
  assert.deepEqual(await r.json(), { sid: 'plain' })
  assert.equal(lines.length, 1)
  assert.match(lines[0], / "custom"\n$/)
})

test('combined adapters read the URL token at finish when serialization changes it', async (t) => {
  const lines = []
  const app = stack(lines)
  const morgan = require('morgan')
  const original = morgan.url
  t.after(() => {
    morgan.url = original
  })
  const item = {
    toJSON() {
      process.nextTick(() => morgan.token('url', (req, res) => `/late/${req.cookies.sid}/${res.statusCode}`))
      return 42
    },
  }
  app.get('/items', (_req, res) => res.json({ item }))
  const { base, close } = await start(app)
  t.after(close)
  const response = await fetch(`${base}/items`, { headers: { cookie: 'sid=abc' } })
  assert.equal(await response.text(), '{"item":42}')
  assert.equal(lines.length, 1)
  assert.match(lines[0], /"GET \/late\/abc\/200 HTTP\/1.1"/)
})

test('a custom named combined format keeps the Morgan formatter', async (t) => {
  const morgan = require('morgan')
  const saved = morgan.combined
  t.after(() => {
    morgan.combined = saved
  })
  morgan.format('combined', (_tokens, req) => `custom ${req.url}`)
  const lines = []
  const app = stack(lines)
  app.get('/', (req, res) => res.json({ message: req.cookies.sid }))
  const { base, close } = await start(app)
  t.after(close)
  await (await fetch(base)).text()
  assert.deepEqual(lines, ['custom /\n'])
})

test('a thrown handler preserves edits to the per-request cookie object', async (t) => {
  const lines = []
  const app = stack(lines)
  const mutate = (jar) => {
    jar.sid = 'updated'
    throw new Error('after mutation')
  }
  app.get('/', (req, res) => res.json({ x: mutate(req.cookies) }))
  app.use((_err, req, res, _next) => res.status(500).json({ sid: req.cookies.sid }))
  const { base, close } = await start(app)
  t.after(close)
  const res = await fetch(base, { headers: { cookie: 'sid=original' } })
  assert.deepEqual(await res.json(), { sid: 'updated' })
  assert.equal(lines.length, 1)
})

for (const [mode, fallback] of Object.entries({
  both: [3, 0, 0],
  cookies: [0, 3, 0],
  logging: [0, 0, 3],
  stock: [0, 0, 0],
})) {
  test(`stateful middleware stack with ${mode} delivers one log per hit`, async (t) => {
    const items = Array.from({ length: 40 }, (_, i) => ({ id: i, name: `item-${i}`, price: i * 3.5, tags: ['a', 'b'] }))
    const lines = []
    const stats = { calls: 0, skipped: 0 }
    const app = express()
    app[Symbol.for('express-rs.pipelineStats')] = stats
    const parse = mode === 'both' || mode === 'cookies' ? cookies : require('cookie-parser')
    const logger = mode === 'both' || mode === 'logging' ? log : require('morgan')
    app.use((isExpress ? require('helmet') : express.helmet)())
    app.use((isExpress ? require('cors') : express.cors)())
    app.use(parse())
    app.use(express.json())
    app.use(logger('combined', { stream: { write: (line) => lines.push(line) } }))
    let hits = 0
    app.get('/api/items/:id', (req, res) => res.json({ id: req.params.id, sid: req.cookies.sid, n: ++hits, items }))
    const { base, close } = await start(app)
    t.after(close)
    for (let n = 1; n <= 3; n++) {
      const r = await fetch(`${base}/api/items/7`, { headers: { cookie: 'sid=abc', origin: 'https://app.example' } })
      assert.equal(r.status, 200)
      assert.equal(r.headers.get('access-control-allow-origin'), '*')
      assert.ok(r.headers.has('content-security-policy') && r.headers.has('etag'))
      assert.equal(await r.text(), JSON.stringify({ id: '7', sid: 'abc', n, items }))
      assert.equal(lines.length, n)
      assert.ok(lines[n - 1].includes(`"GET /api/items/7 HTTP/1.1" 200 ${r.headers.get('content-length')} `))
    }
    if (isExpress) return
    const expected = hasMiddlewareMetadata() ? [3, 0, 0] : fallback
    assert.deepEqual([stats.stack ?? 0, stats.cookies ?? 0, stats.logs ?? 0], expected)
  })
}

test('combined writes retain the context at logger registration when a handler changes its store', async (t) => {
  const store = new AsyncLocalStorage()
  const writes = []
  const app = express()
  app.use(cookies())
  app.use(log('combined', { stream: { write: () => writes.push(store.getStore()) } }))
  function change() {
    store.enterWith('handler')
    return true
  }
  app.get('/ctx', (req, res) => res.json({ sid: req.cookies.sid, changed: change() }))
  const { base, close } = await store.run('listener', () => start(app))
  t.after(close)
  await (await fetch(`${base}/ctx`, { headers: { cookie: 'sid=a' } })).text()
  assert.deepEqual(writes, ['listener'])
})

test('compact logs use the completion second across a UTC date change', async (t) => {
  const lines = []
  const app = express()
  const stats = { skipped: 0 }
  app[Symbol.for('express-rs.pipelineStats')] = stats
  app.use(cookies())
  app.use(log('combined', { stream: { write: (line) => lines.push(line) } }))
  function tick(id) {
    if (id === '2') t.mock.timers.tick(500)
    return id
  }
  app.get('/clock/:id', (req, res) => res.json({ id: tick(req.params.id) }))
  const { base, close } = await start(app)
  t.after(close)
  // Mock only after listen so the global guards select the compact route.
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2025, 11, 31, 23, 59, 59, 500) })
  for (const id of ['0', '1', '2']) {
    const response = await fetch(`${base}/clock/${id}`, { headers: { 'user-agent': 'clock' } })
    assert.deepEqual(await response.json(), { id })
  }
  if (!isExpress) assert.equal(stats.stack, 3)
  const dates = ['31/Dec/2025:23:59:59', '31/Dec/2025:23:59:59', '01/Jan/2026:00:00:00']
  assert.deepEqual(
    lines,
    dates.map((date, i) => `127.0.0.1 - - [${date} +0000] "GET /clock/${i} HTTP/1.1" 200 10 "-" "clock"\n`),
  )
})

test('rotated cookie secrets verify old signatures and reject tampering through the package', async (t) => {
  const { sign } = createRequire(require.resolve('cookie-parser'))('cookie-signature')
  const signed = (value, key) => encodeURIComponent(`s:${sign(value, key)}`)
  const app = express()
  const stats = { skipped: 0 }
  app[Symbol.for('express-rs.pipelineStats')] = stats
  app.use(cookies(['current', 'previous']))
  app.get('/', (req, res) => res.json({ plain: req.cookies, secret: req.secret, signed: req.signedCookies }))
  const { base, close } = await start(app)
  t.after(close)
  const cookie = [
    'plain=ok',
    `sid=${signed('session', 'previous')}`,
    `data=${signed('j:{"ok":true}', 'current')}`,
    `bad=${signed('session', 'previous')}x`,
  ].join('; ')
  const response = await fetch(base, { headers: { cookie } })
  assert.deepEqual(await response.json(), {
    plain: { plain: 'ok' },
    secret: 'current',
    signed: { sid: 'session', data: { ok: true }, bad: false },
  })
  if (!isExpress) assert.equal(stats.cookies ?? 0, 0)
})

test('a throwing immediate skip callback reaches the error handler exactly once', async (t) => {
  const app = express()
  const events = []
  app.use(
    log('combined', {
      immediate: true,
      stream: { write: () => events.push('write') },
      skip(req) {
        events.push(req.url)
        throw new Error('skip failed')
      },
    }),
  )
  app.get('/', (_req, res) => res.end('unexpected'))
  app.use((err, _req, res, _next) => {
    events.push(err.message)
    res.status(500).end()
  })
  const { base, close } = await start(app)
  t.after(close)
  const response = await fetch(base)
  assert.equal(response.status, 500)
  await response.text()
  assert.deepEqual(events, ['/', 'skip failed'])
})

test('compact writes preserve order when a slow stream queues the next line', async (t) => {
  const app = express()
  const stats = { skipped: 0 }
  app[Symbol.for('express-rs.pipelineStats')] = stats
  const lines = []
  let release
  const stream = new Writable({
    highWaterMark: 1,
    write(chunk, _encoding, done) {
      lines.push(chunk.toString().replace(/\[[^\]]+\]/, '[date]'))
      if (lines.length === 1) release = done
      else done()
    },
  })
  t.after(() => stream.destroy())
  app.use(cookies())
  app.use(log('combined', { stream }))
  app.get('/slow/:id', (req, res) => res.json({ id: req.params.id }))
  const { base, close } = await start(app)
  t.after(close)
  for (const id of ['a', 'b']) {
    const response = await fetch(`${base}/slow/${id}`, { headers: { 'user-agent': 'slow' } })
    assert.deepEqual(await response.json(), { id })
  }
  assert.equal(stream.writableNeedDrain, true)
  assert.equal(lines.length, 1)
  release()
  await new Promise((resolve) => stream.end(resolve))
  assert.deepEqual(lines, [
    '127.0.0.1 - - [date] "GET /slow/a HTTP/1.1" 200 10 "-" "slow"\n',
    '127.0.0.1 - - [date] "GET /slow/b HTTP/1.1" 200 10 "-" "slow"\n',
  ])
  if (!isExpress) assert.equal(stats.stack, 2)
})

// Splits one complete content-length reply off `data`, or returns undefined.
function nextReply(data) {
  const end = data.indexOf('\r\n\r\n')
  if (end < 0) return
  const [status, ...lines] = data.subarray(0, end).toString().split('\r\n')
  const fields = lines.map((l) => l.split(/: (.*)/s, 2)).map(([k, v]) => [k.toLowerCase(), v])
  const headers = fields.filter(([k]) => !['date', 'etag'].includes(k))
  const size = Number(fields.find(([k]) => k === 'content-length')?.[1] ?? 0)
  if (data.length < end + 4 + size) return
  const body = data.subarray(end + 4, end + 4 + size).toString()
  return { reply: { status, headers, body }, rest: data.subarray(end + 4 + size) }
}

// Reads `count` complete HTTP/1.1 replies from one connection.
function exchange(port, payload, count) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write(payload))
    let data = Buffer.alloc(0)
    const replies = []
    socket.on('error', reject)
    socket.on('data', (chunk) => {
      data = Buffer.concat([data, chunk])
      for (let next = nextReply(data); next; next = nextReply(data)) {
        replies.push(next.reply)
        data = next.rest
      }
      if (replies.length === count) {
        socket.end()
        resolve(replies)
      }
    })
  })
}

test('the raw libuv GET path sends the same replies and logs as the hyper path', async (t) => {
  const lines = []
  const app = stack(lines)
  const stats = {}
  app[Symbol.for('express-rs.pipelineStats')] = stats
  app.get('/api/items/:id', (req, res) => res.json({ id: req.params.id, sid: req.cookies.sid, ok: true }))
  const { server, close } = await start(app)
  t.after(close)
  const port = server.address().port
  const head = (extra = '') =>
    `GET /api/items/7?q=1 HTTP/1.1\r\nhost: x\r\naccept: */*\r\nuser-agent: raw\r\ncookie: sid=abc\r\norigin: https://app.example\r\n${extra}\r\n`
  const direct = await exchange(port, head(), 1)
  const hyper = await exchange(port, head('x-probe: 1\r\n'), 1)
  assert.deepEqual(direct, hyper)
  assert.equal(direct[0].status, 'HTTP/1.1 200 OK')
  assert.equal(direct[0].body, '{"id":"7","sid":"abc","ok":true}')
  // Keep-alive, then a pipelined pair and a conditional request that only hyper may answer.
  const kept = await exchange(port, head(), 1)
  assert.deepEqual(kept, direct)
  const piped = await exchange(port, head() + head(), 2)
  assert.deepEqual(piped, [direct[0], direct[0]])
  const [fresh] = await exchange(port, head('if-none-match: *\r\n'), 1)
  assert.equal(fresh.status, 'HTTP/1.1 304 Not Modified')
  const [bad] = await exchange(port, head('cookie: sid=two\r\n'), 1)
  assert.equal(bad.body, '{"id":"7","sid":"abc","ok":true}')
  await new Promise(setImmediate)
  assert.equal(lines.length, 7)
  const line = '127.0.0.1 - - [date] "GET /api/items/7?q=1 HTTP/1.1" 200 32 "-" "raw"\n'
  assert.deepEqual(new Set(lines.filter((l) => !l.includes(' 304 '))), new Set([line]))
  if (!isExpress) assert.ok(stats.stack >= 5)
})

test('request targets hyper rejects never reach the handler on the raw libuv path', async (t) => {
  const lines = []
  const app = stack(lines)
  let hits = 0
  app.get('/', (_req, res) => res.json({ n: ++hits }))
  const { server, close } = await start(app)
  t.after(close)
  const port = server.address().port
  for (const target of ['#x', '?x']) {
    const head = (extra = '') => `GET ${target} HTTP/1.1\r\nhost: x\r\n${extra}\r\n`
    const [direct] = await exchange(port, head(), 1)
    const [hyper] = await exchange(port, head('x-probe: 1\r\n'), 1)
    assert.deepEqual({ target, ...direct }, { target, ...hyper })
  }
  if (!isExpress) assert.equal(hits, 0)
})
