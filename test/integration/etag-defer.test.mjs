// RX-29: the default ETag is hashed in Rust (off the V8 thread). Headers and 304 decisions must match Express byte for byte.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import http from 'node:http'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { express, isExpress, start } from './_target.mjs'

const tag = (body, weak = true) => {
  const buf = Buffer.from(body)
  const h = createHash('sha1').update(buf).digest('base64').substring(0, 27)
  return `${weak ? 'W/' : ''}"${buf.length.toString(16)}-${h}"`
}
const KEEP = ['etag', 'content-length', 'content-type', 'x-powered-by', 'last-modified', 'cache-control']
// node:http, not fetch: fetch adds `Cache-Control: no-cache` to a conditional request, which makes it stale.
function get(base, path, init = {}) {
  const headers = { 'accept-encoding': 'identity', ...init.headers }
  return new Promise((resolve, reject) => {
    http
      .request(base + path, { method: init.method ?? 'GET', headers }, (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          const kept = Object.fromEntries(
            KEEP.flatMap((k) => (res.headers[k] === undefined ? [] : [[k, res.headers[k]]])),
          )
          resolve({ status: res.statusCode, headers: kept, body: Buffer.concat(chunks).toString('latin1') })
        })
      })
      .on('error', reject)
      .end()
  })
}

function build(setting) {
  const app = express()
  if (setting !== undefined) app.set('etag', setting)
  const seen = {}
  app.get('/str', (req, res) => res.send('hello world'))
  app.get('/utf8', (req, res) => res.send('ünïcødé ✓ 🚀'))
  app.get('/empty', (req, res) => res.send(''))
  app.get('/buf', (req, res) => res.send(Buffer.from([0, 255, 1, 2, 3])))
  app.get('/blocks', (req, res) => res.send(Buffer.from('雪'.repeat(1024))))
  app.get('/obj', (req, res) => res.json({ a: 1, b: [1, 2, 3] }))
  app.get('/created', (req, res) => res.status(201).send('made'))
  app.get('/own', (req, res) => res.set('ETag', '"mine"').send('own tag'))
  app.get('/lm', (req, res) => res.set('Last-Modified', 'Wed, 21 Oct 2015 07:28:00 GMT').send('dated'))
  app.get('/read', (req, res) => {
    res.send('read back')
    seen.afterSend = res.getHeader('ETag') ?? null
    res.on('finish', () => {
      seen.finish = res.get('ETag') ?? null
      seen.all = res.getHeaders().etag ?? null
    })
  })
  app.get('/hook', (req, res) => {
    const writeHead = res.writeHead
    res.writeHead = function (...a) {
      seen.inHead = this.getHeader('ETag') ?? null
      return writeHead.apply(this, a)
    }
    res.send('hooked')
  })
  app.get('/cookie', (req, res) => res.send(`c:${req.headers.cookie ?? ''}`))
  app.get('/rewrite', (req, res) => {
    req.headers['if-none-match'] = tag('rewritten')
    res.send('rewritten')
  })
  app.get('/replace', (req, res) => {
    req.headers = { 'if-none-match': tag('replaced') }
    res.send('replaced')
  })
  app.get('/enum', (req, res) => res.send(`n:${Object.keys(req.headers).length > 0}`))
  app.get('/seen', (req, res) => res.json(seen))
  return app
}

async function withApp(setting, fn) {
  const s = await start(build(setting))
  try {
    await fn(s.base)
  } finally {
    await s.close()
  }
}

test('default weak ETag, Content-Length and Content-Type match the independent hash', async () => {
  await withApp(undefined, async (base) => {
    const cases = [
      ['/str', Buffer.from('hello world'), 'text/html; charset=utf-8'],
      ['/utf8', Buffer.from('ünïcødé ✓ 🚀'), 'text/html; charset=utf-8'],
      ['/empty', Buffer.alloc(0), 'text/html; charset=utf-8'],
      ['/buf', Buffer.from([0, 255, 1, 2, 3]), 'application/octet-stream'],
      ['/blocks', Buffer.from('雪'.repeat(1024)), 'application/octet-stream'],
      ['/obj', Buffer.from('{"a":1,"b":[1,2,3]}'), 'application/json; charset=utf-8'],
      ['/created', Buffer.from('made'), 'text/html; charset=utf-8'],
    ]
    for (const [path, bytes, type] of cases) {
      const r = await get(base, path)
      assert.equal(r.headers.etag, tag(bytes), path)
      assert.equal(r.headers['content-length'], String(bytes.length), path)
      assert.equal(r.headers['content-type'], type, path)
      assert.equal(r.headers['x-powered-by'], 'Express', path)
      assert.deepEqual(Buffer.from(r.body, 'latin1'), bytes, path)
    }
    assert.equal((await get(base, '/created')).status, 201)
  })
})

test('strong ETag setting', async () => {
  await withApp('strong', async (base) => {
    assert.equal((await get(base, '/str')).headers.etag, tag('hello world', false))
    assert.equal((await get(base, '/obj')).headers.etag, tag('{"a":1,"b":[1,2,3]}', false))
  })
})

test('etag false, custom function and a handler-set ETag keep their values', async () => {
  await withApp(false, async (base) => assert.equal((await get(base, '/str')).headers.etag, undefined))
  await withApp(
    (body) => `"custom-${body.length}"`,
    async (base) => {
      assert.equal((await get(base, '/str')).headers.etag, '"custom-11"')
    },
  )
  await withApp(undefined, async (base) => assert.equal((await get(base, '/own')).headers.etag, '"mine"'))
})

test('HEAD gets the ETag of the body it does not send', async () => {
  await withApp(undefined, async (base) => {
    const r = await get(base, '/str', { method: 'HEAD' })
    assert.equal(r.status, 200)
    assert.equal(r.headers.etag, tag('hello world'))
    assert.equal(r.body, '')
  })
})

test('conditional requests: 304 on If-None-Match (strong, weak, list, *) and If-Modified-Since', async () => {
  await withApp(undefined, async (base) => {
    const t = tag('hello world')
    for (const inm of [t, t.slice(2), `"zzz", ${t}`, '*']) {
      const r = await get(base, '/str', { headers: { 'if-none-match': inm } })
      assert.equal(r.status, 304, inm)
      assert.equal(r.body, '')
      assert.equal(r.headers['content-type'], undefined)
      assert.equal(r.headers['content-length'], undefined)
      assert.equal(r.headers.etag, t)
    }
    assert.equal((await get(base, '/str', { headers: { 'if-none-match': '"other"' } })).status, 200)
    assert.equal(
      (await get(base, '/str', { headers: { 'if-none-match': t, 'cache-control': 'no-cache' } })).status,
      200,
    )
    const lm = { 'if-modified-since': 'Wed, 21 Oct 2015 07:28:00 GMT' }
    assert.equal((await get(base, '/lm', { headers: lm })).status, 304)
    assert.equal(
      (await get(base, '/lm', { headers: { 'if-modified-since': 'Tue, 20 Oct 2015 07:28:00 GMT' } })).status,
      200,
    )
  })
})

test('a handler that reads, rewrites, replaces or enumerates req.headers gets Express answers', async () => {
  await withApp(undefined, async (base) => {
    const c = await get(base, '/cookie', { headers: { cookie: 'a=1' } })
    assert.equal(c.headers.etag, tag('c:a=1'))
    for (const p of ['/rewrite', '/replace']) assert.equal((await get(base, p)).status, 304, p)
    const e = await get(base, '/enum')
    assert.equal(e.status, 200)
    assert.equal(e.headers.etag, tag('n:true'))
  })
})

// Review (Opus 5.5): user code that runs inside send() and calls the `etag` package must get a real value, not the marker.
test('a custom etag fn and a hook that call etag() get real values', async () => {
  const etagPkg = createRequire(import.meta.url)(
    createRequire(import.meta.url).resolve('etag', { paths: [createRequire(import.meta.url).resolve('express')] }),
  )
  const custom = express()
  custom.set('etag', (body) => `"v2-${etagPkg(body).slice(1)}`)
  custom.get('/a', (req, res) => res.send('custom'))
  const hooked = express()
  hooked.get('/k', (req, res) => {
    const writeHead = res.writeHead
    res.writeHead = function (...a) {
      this.setHeader('X-Other', etagPkg('other'))
      return writeHead.apply(this, a)
    }
    res.set('ETag', '"mine"').send('hooked')
  })
  // A res.json override reached through res.send(obj) is user code too.
  const over = express()
  over.use((req, res, next) => {
    const json = res.json
    res.json = function (obj) {
      this.set('ETag', `"v2-${etagPkg(JSON.stringify(obj)).slice(1)}`)
      return json.call(this, obj)
    }
    next()
  })
  over.get('/p', (req, res) => res.send({ a: 1 }))
  const s3 = await start(over)
  // A patched setHeader gets the value Express passes it: it must be the real ETag.
  const patched = express()
  patched.get('/s', (req, res) => {
    const setHeader = res.setHeader
    res.setHeader = function (name, value) {
      return setHeader.call(this, name, name.toLowerCase() === 'etag' ? value.replace(/"$/, '-x"') : value)
    }
    res.send('hello')
  })
  const s4 = await start(patched)
  const s1 = await start(custom)
  const s2 = await start(hooked)
  try {
    const a = await get(s1.base, '/a')
    assert.equal(a.headers.etag, `"v2-${etagPkg('custom').slice(1)}`)
    const k = await new Promise((resolve, reject) =>
      http.get(`${s2.base}/k`, (res) => resolve(res.headers)).on('error', reject),
    )
    assert.equal(k['x-other'], etagPkg('other'))
    assert.equal(k.etag, '"mine"')
    assert.equal((await get(s4.base, '/s')).headers.etag, tag('hello').replace(/"$/, '-x"'))
    const p = await get(s3.base, '/p')
    assert.equal(p.headers.etag, `"v2-${etagPkg('{"a":1}').slice(1)}`)
  } finally {
    await s1.close()
    await s2.close()
    await s3.close()
    await s4.close()
  }
})

test('a handler or hook that reads the ETag sees the real value', async () => {
  await withApp(undefined, async (base) => {
    await get(base, '/read')
    await get(base, '/hook')
    await new Promise((r) => setTimeout(r, 50))
    const seen = await (await fetch(`${base}/seen`)).json()
    assert.equal(seen.afterSend, tag('read back'))
    assert.equal(seen.finish, tag('read back'))
    assert.equal(seen.all, tag('read back'))
    assert.equal(seen.inHead, tag('hooked'))
  })
})

// Express-rs only: a plain request with no conditional header costs no SHA-1 in JS.
test('RX-29: JS hashes nothing for a request without If-None-Match or If-Modified-Since', {
  skip: isExpress && 'express-rs only',
}, async () => {
  const require = createRequire(import.meta.url)
  const crypto = require('node:crypto')
  const real = crypto.hash
  let calls = 0
  crypto.hash = (...a) => {
    calls++
    return real(...a)
  }
  try {
    const { headerFfiCalls } = require('../../index.js')
    await withApp(undefined, async (base) => {
      const before = headerFfiCalls()
      for (const p of ['/str', '/obj', '/utf8', '/buf']) await get(base, p)
      assert.equal(calls, 0, 'weak ETag is hashed in Rust')
      assert.equal(headerFfiCalls() - before, 0, 'the conditional check reads no header across the FFI')
      await get(base, '/cookie', { headers: { cookie: 'a=1' } })
      assert.equal(calls, 0, 'a plain header read keeps the hash in Rust')
      await get(base, '/str', { headers: { 'if-none-match': tag('hello world') } })
      assert.ok(calls > 0, 'a conditional request still hashes in JS (the 304 decision needs the value)')
    })
  } finally {
    crypto.hash = real
  }
})

test('freshness follows replacement headers even when they come from another request', async () => {
  const app = express()
  let saved
  app.get('/save', (req, res) => {
    saved = req.headers
    res.end()
  })
  app.get('/reuse', (req, res) => {
    req.headers = saved
    res.send('hello')
  })
  const s = await start(app)
  try {
    await get(s.base, '/save', { headers: { 'if-none-match': tag('hello') } })
    assert.equal((await get(s.base, '/reuse')).status, 304)
  } finally {
    await s.close()
  }
})

test('freezing request headers preserves values and validators', async () => {
  const app = express()
  app.get('/', (req, res) => {
    const headers = Object.freeze(req.headers)
    res.send(headers['x-value'])
  })
  const s = await start(app)
  try {
    const headers = { 'x-value': 'hello' }
    assert.equal((await get(s.base, '/', { headers })).body, 'hello')
    assert.equal((await get(s.base, '/', { headers: { ...headers, 'if-none-match': tag('hello') } })).status, 304)
  } finally {
    await s.close()
  }
})
