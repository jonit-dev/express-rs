import assert from 'node:assert/strict'
import http from 'node:http'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { express, isExpress, start } from '../integration/_target.mjs'

const require = createRequire(import.meta.url)
const helmetPkg = require('helmet')
// express-rs replays helmet's headers as one precomputed block; real Express runs the package itself.
const helmet = isExpress ? () => helmetPkg() : express.helmet

function get(base, path) {
  return new Promise((resolve, reject) => {
    http
      .request(base + path, { headers: { cookie: 'sid=abc', origin: 'https://app.example' } }, (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }))
      })
      .on('error', reject)
      .end()
  })
}

// The headers helmet() sets, as a plain object, from a response the app served.
async function servedHeaders(app) {
  const s = await start(app)
  try {
    const { headers } = await get(s.base, '/h')
    // Everything except the ones this route sets and the ones the server adds.
    const own = new Set(['content-type', 'content-length', 'etag', 'date', 'connection', 'keep-alive', 'x-powered-by'])
    return Object.fromEntries(Object.entries(headers).filter(([k]) => !own.has(k)))
  } finally {
    await s.close()
  }
}

test('express.helmet() sends the same headers as helmet(), byte for byte', {
  skip: isExpress && 'express-rs only',
}, async () => {
  const app = express()
  app.use(helmet())
  app.get('/h', (req, res) => res.json({ ok: true }))
  const got = await servedHeaders(app)

  // The same stack with the real package: the reference.
  const reference = await servedHeaders(
    (() => {
      const real = express()
      real.use(helmetPkg())
      real.get('/h', (req, res) => res.json({ ok: true }))
      return real
    })(),
  )
  assert.deepEqual(got, reference)
  assert.equal(got['content-security-policy'].startsWith("default-src 'self'"), true)
  assert.equal(got['strict-transport-security'], 'max-age=31536000; includeSubDomains')
  assert.equal(got['x-frame-options'], 'SAMEORIGIN')
})

test('a header the block holds reads like setHeader had stored it', {
  skip: isExpress && 'express-rs only',
}, async () => {
  const app = express()
  app.use(helmet())
  app.get('/h', (req, res) => {
    res.json({
      frame: res.getHeader('x-frame-options'),
      has: res.hasHeader('X-Frame-Options'),
      names: res.getHeaderNames().includes('x-frame-options'),
      all: res.getHeaders()['x-frame-options'],
      missing: 'x-not-a-helmet-header' in res.getHeaders(),
    })
  })
  const s = await start(app)
  try {
    const { headers } = await get(s.base, '/h')
    assert.deepEqual(JSON.parse(await readBody(s.base, '/h')), {
      frame: 'SAMEORIGIN',
      has: true,
      names: true,
      all: 'SAMEORIGIN',
      missing: false,
    })
    assert.equal(headers['x-frame-options'], 'SAMEORIGIN')
  } finally {
    await s.close()
  }
})

function readBody(base, path) {
  return new Promise((resolve, reject) => {
    http
      .get(base + path, (res) => {
        let body = ''
        res.on('data', (c) => (body += c))
        res.on('end', () => resolve(body))
      })
      .on('error', reject)
  })
}

test('setHeader and removeHeader still win over the block', { skip: isExpress && 'express-rs only' }, async () => {
  const app = express()
  app.use(helmet())
  app.get('/override', (req, res) => {
    res.setHeader('x-frame-options', 'DENY')
    res.json({ frame: res.getHeader('x-frame-options') })
  })
  app.get('/remove', (req, res) => {
    res.removeHeader('x-frame-options')
    res.json({ frame: res.getHeader('x-frame-options') ?? null, has: res.hasHeader('x-frame-options') })
  })
  const s = await start(app)
  try {
    const over = await get(s.base, '/override')
    assert.equal(over.headers['x-frame-options'], 'DENY')
    assert.deepEqual(JSON.parse(await readBody(s.base, '/override')), { frame: 'DENY' })
    const removed = await get(s.base, '/remove')
    assert.equal(removed.headers['x-frame-options'], undefined)
    assert.deepEqual(JSON.parse(await readBody(s.base, '/remove')), { frame: null, has: false })
    // The rest of the block survives a removal.
    assert.equal(removed.headers['x-content-type-options'], 'nosniff')
  } finally {
    await s.close()
  }
})

test('an option computed per request is not replayed: the real package handles it', {
  skip: isExpress && 'express-rs only',
}, async () => {
  const app = express()
  app.use((req, res, next) => {
    res.locals.nonce = 'abc'
    next()
  })
  app.use(
    helmet({
      contentSecurityPolicy: { directives: { scriptSrc: [(req, res) => `'nonce-${res.locals.nonce}'`] } },
    }),
  )
  app.get('/h', (req, res) => res.json({ ok: true }))
  const s = await start(app)
  try {
    const { headers } = await get(s.base, '/h')
    assert.match(headers['content-security-policy'], /nonce-abc/)
  } finally {
    await s.close()
  }
})
