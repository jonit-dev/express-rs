import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { express, isExpress, start } from '../integration/_target.mjs'

// express.rateLimit is an express-rs API: real Express has no such factory.
const opts = { skip: isExpress }
const jsCalls = isExpress ? () => 0 : createRequire(import.meta.url)('../../index.js').jsDispatchCount
const MESSAGE = 'Too many requests, please try again later.'

function makeApp(options, ...before) {
  const app = express()
  for (const mw of before) app.use(mw)
  app.use(express.rateLimit(options))
  app.get('/', (req, res) => res.send('ok'))
  return app
}

test('AC-1: the 6th request in a window is 429 with express-rate-limit headers and 0 JS calls', opts, async () => {
  const s = await start(makeApp({ windowMs: 60_000, limit: 5 }))
  try {
    for (let i = 1; i <= 5; i++) {
      const r = await fetch(s.base)
      assert.equal(r.status, 200)
      assert.equal(r.headers.get('ratelimit-policy'), '5;w=60')
      assert.equal(r.headers.get('ratelimit-limit'), '5')
      assert.equal(r.headers.get('ratelimit-remaining'), String(5 - i))
      assert.ok(Number(r.headers.get('ratelimit-reset')) <= 60)
      assert.equal(await r.text(), 'ok')
    }
    const before = jsCalls()
    const r = await fetch(s.base)
    assert.equal(jsCalls() - before, 0, 'a rejected request must not reach JS')
    assert.equal(r.status, 429)
    assert.equal(await r.text(), MESSAGE)
    assert.equal(r.headers.get('content-type'), 'text/html; charset=utf-8')
    assert.equal(r.headers.get('ratelimit-limit'), '5')
    assert.equal(r.headers.get('ratelimit-remaining'), '0')
    assert.ok(Number(r.headers.get('retry-after')) > 0)
    assert.equal(r.headers.get('retry-after'), r.headers.get('ratelimit-reset'))
    assert.match(r.headers.get('etag'), /^W\/"/)
    assert.equal(r.headers.get('x-powered-by'), 'Express')
  } finally {
    await s.close()
  }
})

test('AC-1: the window ends and the key is served again', opts, async () => {
  const s = await start(makeApp({ windowMs: 300, limit: 1 }))
  try {
    assert.equal((await fetch(s.base)).status, 200)
    assert.equal((await fetch(s.base)).status, 429)
    await new Promise((r) => setTimeout(r, 400))
    assert.equal((await fetch(s.base)).status, 200)
  } finally {
    await s.close()
  }
})

test('a key function counts per key in JS and still answers 429', opts, async () => {
  const key = (req) => req.get('x-user') ?? 'anon'
  const s = await start(makeApp({ windowMs: 60_000, limit: 1, key }))
  try {
    const get = (user) => fetch(s.base, { headers: { 'x-user': user } })
    assert.equal((await get('a')).status, 200)
    assert.equal((await get('a')).status, 429)
    assert.equal((await get('b')).status, 200)
  } finally {
    await s.close()
  }
})

test('a limiter behind other JS middleware still limits', opts, async () => {
  const before = (req, res, next) => {
    res.set('X-First', 'yes')
    next()
  }
  const s = await start(makeApp({ windowMs: 60_000, limit: 1 }, before))
  try {
    assert.equal((await fetch(s.base)).status, 200)
    const r = await fetch(s.base)
    assert.equal(r.status, 429)
    assert.equal(r.headers.get('x-first'), 'yes')
  } finally {
    await s.close()
  }
})

test('trust proxy counts by the forwarded address', opts, async () => {
  const app = express()
  app.set('trust proxy', true)
  app.use(express.rateLimit({ windowMs: 60_000, limit: 1 }))
  app.get('/', (req, res) => res.send('ok'))
  const s = await start(app)
  try {
    const get = (ip) => fetch(s.base, { headers: { 'x-forwarded-for': ip } })
    assert.equal((await get('10.0.0.1')).status, 200)
    assert.equal((await get('10.0.0.1')).status, 429)
    assert.equal((await get('10.0.0.2')).status, 200)
  } finally {
    await s.close()
  }
})

test('options are validated', opts, () => {
  assert.throws(() => express.rateLimit({ windowMs: 0, limit: 5 }), TypeError)
  assert.throws(() => express.rateLimit({ windowMs: 1000, limit: 0 }), TypeError)
  assert.throws(() => express.rateLimit({ windowMs: 1000, limit: 5, key: 'user' }), TypeError)
})

test('a cache behind the limiter does not hide hits from it', opts, async () => {
  const app = express()
  let handled = 0
  app.use(express.rateLimit({ windowMs: 60_000, limit: 2 }))
  app.use(express.cache({ ttlMs: 60_000 }))
  app.get('/', (req, res) => res.send(`n${++handled}`))
  const s = await start(app)
  try {
    const first = await fetch(s.base)
    assert.equal(first.headers.get('ratelimit-remaining'), '1')
    const second = await fetch(s.base)
    assert.equal(await second.text(), 'n1', 'the second reply is the cached one')
    assert.equal(second.headers.get('ratelimit-remaining'), '0', 'its limit headers are its own')
    assert.equal((await fetch(s.base)).status, 429)
    assert.equal(handled, 1)
  } finally {
    await s.close()
  }
})

test('static files behind the limiter are limited', opts, async () => {
  const root = fileURLToPath(new URL('./fixtures/public', import.meta.url))
  const app = express()
  app.use(express.rateLimit({ windowMs: 60_000, limit: 1 }))
  app.use(express.static(root))
  const s = await start(app)
  try {
    assert.equal((await fetch(`${s.base}/hello.txt`)).status, 200)
    assert.equal((await fetch(`${s.base}/hello.txt`)).status, 429)
  } finally {
    await s.close()
  }
})

test('two stacked limiters both count', opts, async () => {
  const app = express()
  app.use(express.rateLimit({ windowMs: 60_000, limit: 3 }))
  app.use(express.rateLimit({ windowMs: 150, limit: 1 }))
  app.get('/', (req, res) => res.send('ok'))
  const s = await start(app)
  try {
    assert.equal((await fetch(s.base)).status, 200) // 1 of 3
    assert.equal((await fetch(s.base)).status, 429) // short window full; still counts toward the 3
    assert.equal((await fetch(s.base)).status, 429) // 3 of 3 (2 and 3 were counted)
    await new Promise((r) => setTimeout(r, 250))
    assert.equal((await fetch(s.base)).status, 429, 'the long window is over its limit')
  } finally {
    await s.close()
  }
})
