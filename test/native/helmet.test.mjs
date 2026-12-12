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

test('two helmet layers layer their headers instead of replacing them', {
  skip: isExpress && 'express-rs only',
}, async () => {
  const app = express()
  app.use(helmet())
  app.use('/api', helmet({ strictTransportSecurity: false, xFrameOptions: { action: 'deny' } }))
  app.get('/api/h', (req, res) => res.json({ ok: true }))
  const s = await start(app)
  try {
    const { headers } = await get(s.base, '/api/h')
    // The second layer's values win, the first layer's other headers stay.
    assert.equal(headers['x-frame-options'], 'DENY')
    // The second layer disabled hsts; it never removes what the first layer set, exactly as two real helmet layers behave.
    assert.equal(headers['strict-transport-security'], 'max-age=31536000; includeSubDomains')
    assert.equal(headers['x-content-type-options'], 'nosniff')
    assert.equal(headers['content-security-policy'].startsWith("default-src 'self'"), true)
  } finally {
    await s.close()
  }
})

test('a response that is not the Rust facade still gets the headers (app.inject)', {
  skip: isExpress && 'express-rs only',
}, async () => {
  const app = express()
  app.use(helmet())
  app.get('/h', (req, res) => res.json({ ok: true }))
  const res = await app.inject({ method: 'GET', url: '/h' })
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers['x-frame-options'], 'SAMEORIGIN')
  assert.equal(res.headers['x-content-type-options'], 'nosniff')
})

test('req.ip follows the compiled trust proxy fn, not the raw setting', {
  skip: isExpress && 'express-rs only',
}, async () => {
  const app = express()
  app.set('trust proxy fn', () => true)
  app.get('/ip', (req, res) => res.json({ ip: req.ip, ips: req.ips }))
  const s = await start(app)
  try {
    const body = await new Promise((resolve, reject) => {
      http
        .get(s.base + '/ip', { headers: { 'x-forwarded-for': '1.2.3.4' } }, (res) => {
          let data = ''
          res.on('data', (c) => (data += c))
          res.on('end', () => resolve(JSON.parse(data)))
        })
        .on('error', reject)
    })
    assert.deepEqual(body, { ip: '1.2.3.4', ips: ['1.2.3.4'] })
  } finally {
    await s.close()
  }
})

test('each Helmet layer replaces earlier writes and restores removed headers', async () => {
  const app = express()
  app.use((req, res, next) => {
    res.setHeader('X-Frame-Options', 'DENY')
    next()
  })
  app.use(helmet())
  app.use((req, res, next) => {
    res.setHeader('X-First-Frame', res.getHeader('x-frame-options'))
    res.removeHeader('X-Frame-Options')
    next()
  })
  app.use(helmet())
  app.get('/h', (req, res) => res.json({ ok: true }))
  const headers = await servedHeaders(app)
  assert.equal(headers['x-first-frame'], 'SAMEORIGIN')
  assert.equal(headers['x-frame-options'], 'SAMEORIGIN')
})

test('synchronous Helmet replies send dynamic fields without repeating security header text', {
  skip: isExpress,
}, async () => {
  const binding = require('../../index.js')
  const flush = binding.flushReplies
  const heads = []
  binding.flushReplies = (frame, ...args) => {
    for (let i = 3; i < frame.length; i += 5) heads.push(frame[i])
    return flush(frame, ...args)
  }
  const app = express()
  app.use(helmet())
  app.get('/h', (_req, res) => res.set('X-Dynamic', 'one').json({ ok: true }))
  const s = await start(app)
  try {
    const { headers } = await get(s.base, '/h')
    assert.equal(headers['x-dynamic'], 'one')
    assert.equal(headers['x-frame-options'], 'SAMEORIGIN')
    assert.equal(heads.length, 1)
    assert.match(heads[0], /x-dynamic:one/i)
    assert.doesNotMatch(heads[0], /x-frame-options/i)
  } finally {
    binding.flushReplies = flush
    await s.close()
  }
})

test('one dispatch can finish responses with distinct Helmet policies and a plain response', async () => {
  const app = express()
  const protect = isExpress ? helmetPkg : express.helmet
  app.use('/first', protect())
  app.use('/second', protect({ xFrameOptions: { action: 'deny' } }))
  const pending = []
  app.use((_req, res) => {
    pending.push(res)
    if (pending.length === 3) for (const response of pending) response.json({ ok: true })
  })
  const s = await start(app)
  try {
    const replies = await Promise.all(['/first', '/second', '/plain'].map((path) => get(s.base, path)))
    assert.deepEqual(
      replies.map((r) => r.headers['x-frame-options']),
      ['SAMEORIGIN', 'DENY', undefined],
    )
  } finally {
    await s.close()
  }
})

test('Helmet headers survive a deferred or streaming reply', async () => {
  const app = express()
  app.use(helmet())
  app.get('/later', (_req, res) => setImmediate(() => res.end('later')))
  app.get('/stream', (_req, res) => {
    res.flushHeaders()
    res.end('stream')
  })
  const s = await start(app)
  try {
    for (const path of ['/later', '/stream']) {
      const { headers } = await get(s.base, path)
      assert.equal(headers['x-frame-options'], 'SAMEORIGIN')
    }
  } finally {
    await s.close()
  }
})
