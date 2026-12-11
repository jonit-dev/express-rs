import assert from 'node:assert/strict'
import http from 'node:http'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import zlib from 'node:zlib'
import { express, isExpress, start } from '../integration/_target.mjs'

// express.cache is an express-rs API: real Express has no such factory.
const opts = { skip: isExpress }
const jsCalls = isExpress ? () => 0 : createRequire(import.meta.url)('../../index.js').jsDispatchCount

// fetch() adds Cache-Control: no-cache to a conditional request, which makes any reply stale: use node:http.
function conditionalGet(url, etag) {
  return new Promise((resolve, reject) => {
    http
      .get(url, { headers: { 'if-none-match': etag } }, (res) => {
        res.resume()
        res.on('end', () => resolve(res.statusCode))
      })
      .on('error', reject)
  })
}

// An app with counted handlers: `hits.n` is how often a handler ran.
function makeApp(cacheOptions, { before, mountAt } = {}) {
  const app = express()
  const hits = { n: 0 }
  if (before) app.use(before)
  if (!mountAt) app.use(express.cache(cacheOptions))
  const cached = mountAt ? [express.cache(cacheOptions)] : []
  app.get('/data', ...cached, (req, res) => {
    hits.n++
    res.json({ n: hits.n, accept: req.get('accept') ?? null })
  })
  app.get('/no-store', ...cached, (req, res) => {
    hits.n++
    res.set('Cache-Control', 'no-store').send(`n${hits.n}`)
  })
  app.get('/private', ...cached, (req, res) => {
    hits.n++
    res.set('Cache-Control', 'max-age=60, private').send(`n${hits.n}`)
  })
  app.get('/cookie', ...cached, (req, res) => {
    hits.n++
    res.cookie('a', 'b').send(`n${hits.n}`)
  })
  app.get('/missing', ...cached, (req, res) => {
    hits.n++
    res.status(404).send(`n${hits.n}`)
  })
  app.post('/data', ...cached, (req, res) => res.send('posted'))
  return { app, hits }
}

test('AC-2: a second GET is served with 0 JS calls and the same reply', opts, async () => {
  const { app, hits } = makeApp({ ttlMs: 60_000 })
  const s = await start(app)
  try {
    const first = await fetch(`${s.base}/data`)
    const text = await first.text()
    const before = jsCalls()
    const second = await fetch(`${s.base}/data`)
    assert.equal(jsCalls() - before, 0, 'a cache hit must not reach JS')
    assert.equal(second.status, 200)
    assert.equal(await second.text(), text)
    assert.equal(hits.n, 1)
    for (const h of ['content-type', 'etag', 'x-powered-by']) assert.equal(second.headers.get(h), first.headers.get(h))
  } finally {
    await s.close()
  }
})

test('AC-2: no-store, private, cookie, non-200 and non-GET replies are not cached', opts, async () => {
  const { app, hits } = makeApp({ ttlMs: 60_000 })
  const s = await start(app)
  try {
    for (const path of ['/no-store', '/private', '/cookie', '/missing']) {
      const n0 = hits.n
      await (await fetch(s.base + path)).text()
      await (await fetch(s.base + path)).text()
      assert.equal(hits.n - n0, 2, `${path} must reach the handler twice`)
    }
    await fetch(`${s.base}/data`, { method: 'POST' })
    await fetch(`${s.base}/data`, { method: 'POST' })
  } finally {
    await s.close()
  }
})

test('AC-2: an entry expires after ttlMs', opts, async () => {
  const { app, hits } = makeApp({ ttlMs: 200 })
  const s = await start(app)
  try {
    await (await fetch(`${s.base}/data`)).text()
    await (await fetch(`${s.base}/data`)).text()
    assert.equal(hits.n, 1)
    await new Promise((r) => setTimeout(r, 300))
    const r = await fetch(`${s.base}/data`)
    assert.equal((await r.json()).n, 2)
  } finally {
    await s.close()
  }
})

test('the query string and the vary headers split entries', opts, async () => {
  const { app, hits } = makeApp({ ttlMs: 60_000, vary: ['Accept'] })
  const s = await start(app)
  try {
    const get = (path, accept) => fetch(s.base + path, { headers: { accept } }).then((r) => r.json())
    assert.equal((await get('/data?a=1', 'text/plain')).n, 1)
    assert.equal((await get('/data?a=2', 'text/plain')).n, 2)
    assert.equal((await get('/data?a=1', 'application/json')).n, 3)
    assert.deepEqual(await get('/data?a=1', 'text/plain'), { n: 1, accept: 'text/plain' })
    assert.deepEqual(await get('/data?a=1', 'application/json'), { n: 3, accept: 'application/json' })
    assert.equal(hits.n, 3)
  } finally {
    await s.close()
  }
})

test('a reply that varies on an unlisted header is not stored', opts, async () => {
  const app = express()
  let n = 0
  app.use(express.cache({ ttlMs: 60_000 }))
  app.get('/', (req, res) => res.vary('Accept-Language').send(`n${++n}`))
  const s = await start(app)
  try {
    await (await fetch(s.base)).text()
    assert.equal(await (await fetch(s.base)).text(), 'n2')
  } finally {
    await s.close()
  }
})

test('conditional and Authorization requests still reach the handler', opts, async () => {
  const { app, hits } = makeApp({ ttlMs: 60_000 })
  const s = await start(app)
  try {
    const first = await fetch(`${s.base}/data`)
    await first.text()
    const etag = first.headers.get('etag')
    assert.equal(await conditionalGet(`${s.base}/data`, etag), 304)
    assert.equal(hits.n, 1, 'the 304 comes from the stored reply')
    const authed = await fetch(`${s.base}/data`, { headers: { authorization: 'Bearer x' } })
    assert.equal((await authed.json()).n, 2)
  } finally {
    await s.close()
  }
})

test('as route middleware, and behind other JS middleware, the handler still runs once', opts, async () => {
  const before = (req, res, next) => {
    res.set('X-First', 'yes')
    next()
  }
  for (const mode of [{ mountAt: true }, { before }]) {
    const { app, hits } = makeApp({ ttlMs: 60_000 }, mode)
    const s = await start(app)
    try {
      await (await fetch(`${s.base}/data`)).text()
      const r = await fetch(`${s.base}/data`)
      assert.equal((await r.json()).n, 1)
      assert.equal(hits.n, 1, JSON.stringify(mode))
      if (mode.before) assert.equal(r.headers.get('x-first'), 'yes')
    } finally {
      await s.close()
    }
  }
})

test('requests with a cookie or a range reach the handler; vary on cookie keeps users apart', opts, async () => {
  const { app, hits } = makeApp({ ttlMs: 60_000 })
  const s = await start(app)
  try {
    const get = (headers) => fetch(`${s.base}/data`, { headers }).then((r) => r.json())
    assert.equal((await get({ cookie: 'auth=alice' })).n, 1)
    assert.equal((await get({ cookie: 'auth=bob' })).n, 2)
    assert.equal((await get({})).n, 3, 'a guest does not get a reply built for a cookie')
    assert.equal((await get({})).n, 3, 'plain requests share an entry')
    assert.equal((await get({ range: 'bytes=0-2' })).n, 4)
    assert.equal(hits.n, 4)
  } finally {
    await s.close()
  }
  const per = makeApp({ ttlMs: 60_000, vary: ['cookie'] })
  const s2 = await start(per.app)
  try {
    const get = (cookie) => fetch(`${s2.base}/data`, { headers: { cookie } }).then((r) => r.json())
    assert.equal((await get('auth=alice')).n, 1)
    assert.equal((await get('auth=bob')).n, 2)
    assert.equal((await get('auth=alice')).n, 1)
    assert.equal(per.hits.n, 2)
  } finally {
    await s2.close()
  }
})

test(
  'a header added when the head is written (writeHead hook) still keeps a reply out of the cache',
  opts,
  async () => {
    const app = express()
    let n = 0
    app.use(express.cache({ ttlMs: 60_000 }))
    app.use((req, res, next) => {
      const writeHead = res.writeHead
      res.writeHead = function (...args) {
        this.setHeader('Cache-Control', 'private')
        return writeHead.apply(this, args)
      }
      next()
    })
    app.get('/', (req, res) => res.send(`n${++n}`))
    const s = await start(app)
    try {
      await (await fetch(s.base)).text()
      assert.equal(await (await fetch(s.base)).text(), 'n2')
    } finally {
      await s.close()
    }
  },
)

test('a reply built for a client that already left is not stored', opts, async () => {
  const app = express()
  let n = 0
  app.use(express.cache({ ttlMs: 60_000 }))
  app.use((req, res, next) => {
    const writeHead = res.writeHead
    res.writeHead = function (...args) {
      this.setHeader('Cache-Control', 'private') // end() skips the head when the client is gone
      return writeHead.apply(this, args)
    }
    res.on('close', () => {}) // asks Rust to report the disconnect
    next()
  })
  app.get('/', async (req, res) => {
    n++
    if (n === 1) await new Promise((resolve) => res.once('close', resolve))
    res.send(`n${n}`)
  })
  const s = await start(app)
  try {
    const gone = http.get(s.base)
    gone.on('error', () => {})
    await new Promise((r) => setTimeout(r, 100))
    gone.destroy()
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(await (await fetch(s.base)).text(), 'n2')
  } finally {
    await s.close()
  }
})

test('options are validated', opts, () => {
  assert.throws(() => express.cache({ ttlMs: 0 }), TypeError)
  assert.throws(() => express.cache(), TypeError)
})

// audit native-mw-4: a JS compression() encodes inside res.end, after cache() has seen the plain chunk.
function rawGet(url, headers) {
  return new Promise((resolve, reject) => {
    http
      .get(url, { headers }, (res) => {
        const parts = []
        res.on('data', (d) => parts.push(d))
        res.on('end', () => resolve({ res, body: Buffer.concat(parts) }))
      })
      .on('error', reject)
  })
}

const decoded = ({ res, body }) =>
  (res.headers['content-encoding'] === 'gzip' ? zlib.gunzipSync(body) : body).toString()

test(
  'cache() next to the JS compression() never replays a Content-Encoding the body does not match',
  opts,
  async () => {
    const compression = createRequire(import.meta.url)('compression')
    const big = 'x'.repeat(4096)
    for (const order of ['compression first', 'cache first']) {
      const app = express()
      const hits = { n: 0 }
      const layers = [compression({ threshold: 0 }), express.cache({ ttlMs: 60_000, vary: ['accept-encoding'] })]
      app.use(...(order === 'cache first' ? layers.reverse() : layers))
      app.get('/big', (req, res) => {
        hits.n++
        res.type('text').send(big)
      })
      app.get('/cookie', (req, res) => {
        hits.n++
        res.cookie('a', 'b').type('text').send(big)
      })
      const s = await start(app)
      try {
        for (const path of ['/big', '/cookie']) {
          const before = hits.n
          const replies = []
          for (let i = 0; i < 3; i++) replies.push(await rawGet(`${s.base}${path}`, { 'accept-encoding': 'gzip' }))
          for (const r of replies) assert.equal(decoded(r), big, `${order} ${path}`)
          if (path === '/cookie') assert.equal(hits.n - before, 3, `${order}: a Set-Cookie reply is never stored`)
        }
        const plain = await rawGet(`${s.base}/big`, { 'accept-encoding': 'identity' })
        assert.equal(decoded(plain), big, `${order}: a client without gzip gets the plain body`)
      } finally {
        await s.close()
      }
    }
  },
)
