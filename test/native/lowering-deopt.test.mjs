// RX-25 AC-2: an input the IR does not model hands the untouched request to V8 before any byte is sent; the reply
// is Express's, and the deopt counter grows. Every case also runs on real express@5 (TARGET=express).
import assert from 'node:assert/strict'
import http from 'node:http'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { express, isExpress, start } from '../integration/_target.mjs'

const native = isExpress ? undefined : createRequire(import.meta.url)('../../index.js')
const stats = () => (native ? [native.loweredCount(), native.loweredDeoptCount(), native.jsDispatchCount()] : [0, 0, 0])

function makeApp() {
  const app = express()
  app.get('/u/:id', (req, res) => res.json({ id: req.params.id, q: req.query.q }))
  // `req.query.n` is a string, so `<` against a number is the one comparison the VM cannot model:
  // it deopts per request and V8 answers with JS's string-to-number conversion.
  app.get('/v/:id', (req, res) => {
    if (req.query.n < 5) return res.json({ low: true, id: req.params.id })
    return res.json({ low: false, id: req.params.id })
  })
  // Header reads lower, but a repeated header or non-ASCII bytes decode differently here than in Node.
  app.get('/h/:id', (req, res) => res.json({ v: req.get('x-a'), f: req.get('referrer'), r: req.headers.referrer }))
  return app
}

// Raw requests: fetch cannot send a repeated header or arbitrary bytes.
function raw(base, path, headers) {
  const { hostname, port } = new URL(base)
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname, port, method: 'GET', path, agent: false, timeout: 5000, headers }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('timeout', () => req.destroy(new Error(`no answer: ${path}`)))
    req.on('error', reject)
    req.end()
  })
}

/// True when one request to `handler` is answered by the IR.
async function loweredOnce(handler, method) {
  const app = express()
  app[method]('/c/:id', handler)
  const s = await start(app)
  try {
    const [hits0] = stats()
    await fetch(`${s.base}/c/1`).then((r) => r.text())
    return stats()[0] - hits0 > 0
  } finally {
    await s.close()
  }
}

// [case, request headers, expected body, deopts to V8?]
const headerCases = [
  ['plain value', { 'x-a': 'v1' }, '{"v":"v1"}', false],
  ['repeated header', { 'x-a': ['a', 'b'] }, '{"v":"a, b"}', true],
  // Node writes header bytes as latin1, so re-encode: the wire must carry the valid UTF-8 bytes c3 a9,
  // which is exactly the value a UTF-8 decoder would accept and Node would not.
  ['non-ASCII bytes', { 'x-a': Buffer.from('\u00e9', 'utf8').toString('latin1') }, null, true],
  // The primary is falsy, so req.get falls through to referer; the headers map keeps its own empty value.
  ['empty referrer falls back to referer', { referrer: '', referer: 'http://r/' }, '{"f":"http://r/","r":""}', false],
  // `req.get` folds referer/referrer; the `req.headers` map does not, and neither does Node.
  ['referer folds for req.get only', { referer: 'http://r/' }, '{"f":"http://r/"}', false],
  ['empty referer', { referer: '' }, '{"f":""}', false],
]

// [path, expected status, expected body, deopts to V8?]
const cases = [
  ['/u/1?q=a', 200, '{"id":"1","q":"a"}', false],
  ['/u/1', 200, '{"id":"1"}', false],
  ['/u/1?q=a&q=b', 200, '{"id":"1","q":["a","b"]}', true],
  ['/u/1?q=a&z=1&q=b', 200, '{"id":"1","q":["a","b"]}', true],
  ['/u/1?q=%zz', 200, null, true],
  ['/u/1?q=%E0%A4%A', 200, null, true],
  ['/u/%zz', 400, null, true],
  ['/u/%E0%A4%A?q=a', 400, null, true],
  ['/u/1?q=ok&x=%zz', 200, '{"id":"1","q":"ok"}', false], // an unread key never decodes,
  ['/v/1?n=3', 200, '{"low":true,"id":"1"}', true], // string < number: V8 decides
  ['/v/1?n=9', 200, '{"low":false,"id":"1"}', true],
  ['/v/1', 200, '{"low":false,"id":"1"}', true], // undefined < 5 is false in JS
]

for (const [path, status, body, deopt] of cases) {
  test(`AC-2: ${path} -> ${status}${deopt ? ' (deopt to V8)' : ' (lowered)'}`, async () => {
    const s = await start(makeApp())
    try {
      const [hits0, deopts0, js0] = stats()
      const r = await fetch(s.base + path)
      const [hits1, deopts1, js1] = stats()
      assert.equal(r.status, status)
      if (body !== null) assert.equal(await r.text(), body)
      else await r.text()
      if (native) {
        assert.equal(deopts1 - deopts0, deopt ? 1 : 0, 'deopt counter')
        assert.equal(hits1 - hits0, deopt ? 0 : 1, 'lowered counter')
        assert.equal(js1 - js0, deopt ? 1 : 0, 'JS calls')
      }
    } finally {
      await s.close()
    }
  })
}

for (const [label, headers, body, deopt] of headerCases) {
  test(`AC-2: request header, ${label}${deopt ? ' (deopt to V8)' : ' (lowered)'}`, async () => {
    const s = await start(makeApp())
    try {
      const [hits0, deopts0, js0] = stats()
      const r = await raw(s.base, '/h/1', headers)
      const [hits1, deopts1, js1] = stats()
      assert.equal(r.status, 200)
      if (body !== null) assert.equal(r.body, body)
      if (native) {
        assert.equal(deopts1 - deopts0, deopt ? 1 : 0, 'deopt counter')
        assert.equal(hits1 - hits0, deopt ? 0 : 1, 'lowered counter')
        assert.equal(js1 - js0, deopt ? 1 : 0, 'JS calls')
      }
    } finally {
      await s.close()
    }
  })
}

test('AC-2: express.json() no longer blocks lowering, but a body always goes to V8', async () => {
  // The parser answers 400/413 on its own, so a lowered route may only take a request that cannot carry a body.
  const app = express()
  app.use(express.json())
  app.get('/p/:id', (req, res) => res.json({ id: req.params.id }))
  const s = await start(app)
  try {
    const [hits0, , js0] = stats()
    const got = await fetch(`${s.base}/p/7`)
    assert.equal(await got.text(), '{"id":"7"}')
    const [hits1, , js1] = stats()
    if (native) {
      assert.equal(hits1 - hits0, 1, 'lowered despite express.json()')
      assert.equal(js1 - js0, 0, 'no JS call')
    }
    // A body means the parser runs, so every such request goes to V8: a valid one falls through to the 404 for
    // a GET-only route, a malformed one gets body-parser's own 400.
    const post = (body) =>
      fetch(`${s.base}/p/7`, { method: 'POST', headers: { 'content-type': 'application/json' }, body })
    const before = stats()
    assert.equal((await post('{"a":1}')).status, 404)
    const malformed = await post('{"a":')
    assert.equal(malformed.status, 400)
    assert.match(malformed.headers.get('content-type') ?? '', /^text\/html/)
    if (native) assert.equal(stats()[2] - before[2], 2, 'both body requests reached V8')
    // `content-length: 0` still counts as a body for body-parser (type-is hasBody), and its charset check
    // answers 415 before the route runs, so this must not be lowered either.
    const latin1 = await raw(s.base, '/p/7', {
      'content-length': '0',
      'content-type': 'application/json; charset=latin1',
    })
    assert.equal(latin1.status, 415)
    if (native) {
      const [hits, deopts, js] = stats()
      assert.equal(hits - before[0], 0, 'no further lowered hit')
      assert.equal(deopts - before[1], 1, 'the zero-length body deopted')
      assert.equal(js - before[2], 3, 'V8 answered it')
    }
  } finally {
    await s.close()
  }
})

test('AC-2: a handler that reads req.body answers in Rust once the parser buffered it', async () => {
  const app = express()
  app.use(express.json())
  app.post('/b/:id', (req, res) => res.json({ id: req.params.id, n: req.body.n }))
  const s = await start(app)
  const post = (body, type = 'application/json') =>
    fetch(`${s.base}/b/7`, { method: 'POST', headers: { 'content-type': type }, body })
  try {
    const [hits0, , js0] = stats()
    const got = await post('{"n":7}')
    assert.equal(got.status, 200)
    assert.equal(await got.text(), '{"id":"7","n":7}')
    if (native) {
      assert.equal(stats()[0] - hits0, 1, 'lowered with the body buffered')
      assert.equal(stats()[2] - js0, 0, 'no JS call')
    }
    // A body the parser rejects is answered by V8, never by the IR.
    const [hits1, , js1] = stats()
    const malformed = await post('{"n":')
    assert.equal(malformed.status, 400)
    if (native) {
      assert.equal(stats()[0] - hits1, 0, 'not lowered')
      assert.equal(stats()[2] - js1, 1, 'V8 answered')
    }
    // body-parser skips a non-JSON type, so `req.body` is undefined and the handler throws: V8's 500, as Express.
    const [hits2] = stats()
    const skipped = await post('{"n":7}', 'text/plain')
    assert.equal(skipped.status, 500)
    if (native) assert.equal(stats()[0] - hits2, 0, 'a valid JSON body under another type is not lowered')
    // A charset the parser refuses is body-parser's 415, so the request must not be lowered either.
    const [hits3] = stats()
    const latin1 = await post('{"n":7}', 'application/json; charset=latin1')
    assert.equal(latin1.status, 415)
    if (native) assert.equal(stats()[0] - hits3, 0, 'a non-UTF-8 charset is not lowered')
  } finally {
    await s.close()
  }
})

test('AC-2: req.body and req.headers stay in V8 for prototype names and non-lowercase keys', async () => {
  // `req.body` and `req.headers` are ordinary objects: their prototype answers names the IR would call undefined,
  // and Node lower-cases every header key, so a mixed-case key is undefined in Express.
  // Header shapes run as a GET with no body and no body parser, so nothing else can explain the miss.
  for (const handler of [
    (req, res) => res.json({ c: req.headers.constructor }),
    (req, res) => res.json({ v: req.headers['X-A'] }),
    (req, res) => res.json({ v: req.headers['x-a'], c: req.headers.constructor }),
  ]) {
    assert.equal(await loweredOnce(handler, 'get'), false, `should stay in V8: ${handler}`)
  }
  // A body read needs the JSON parser: with only express.urlencoded() it stays in V8.
  const urlencoded = express()
  urlencoded.use(express.urlencoded())
  urlencoded.post('/c/:id', (req, res) => res.json({ a: req.body.a }))
  const s = await start(urlencoded)
  try {
    const [hits0] = stats()
    const r = await fetch(`${s.base}/c/1`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'a=1',
    })
    assert.equal(r.status, 200)
    if (native) assert.equal(stats()[0] - hits0, 0, 'no JSON parser: not lowered')
  } finally {
    await s.close()
  }
})

test('AC-2: a deopt sends no byte before V8 answers (one response, one status line)', { skip: isExpress }, async () => {
  const s = await start(makeApp())
  try {
    const r = await fetch(`${s.base}/u/1?q=a&q=b`)
    assert.equal(r.status, 200)
    assert.deepEqual(await r.json(), { id: '1', q: ['a', 'b'] })
    assert.equal(r.headers.get('x-powered-by'), 'Express')
  } finally {
    await s.close()
  }
})
