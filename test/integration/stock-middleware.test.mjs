import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import cookieParser from 'cookie-parser'
import oracle from 'express'
import morgan from 'morgan'
import { express, start } from './_target.mjs'

const require = createRequire(import.meta.url)
const { sign } = createRequire(require.resolve('cookie-parser'))('cookie-signature')

async function listen(t, factory, setup) {
  const app = factory()
  const lines = []
  const stats = { skipped: 0 }
  app[Symbol.for('express-rs.pipelineStats')] = stats
  setup(app, { write: (line) => lines.push(Buffer.from(line)) })
  const { base, close } = await start(app)
  t.after(close)
  assert.deepEqual(lines, [])
  return { base, lines, stats }
}

async function compare(t, setup, inputs) {
  const reference = await listen(t, oracle, setup)
  const actual = await listen(t, express, setup)
  // Freeze only after both listeners have selected their dispatch paths.
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 2, 3, 4, 5) })
  const bodies = []
  for (const [path, cookie] of inputs) {
    const headers = { 'user-agent': path.startsWith('/items') ? 'test' : 'a"b\\c', referer: 'https://example.org/' }
    if (cookie) headers.cookie = cookie
    const read = async ({ base }) => {
      const r = await fetch(base + path, { headers })
      assert.equal(r.status, 200)
      return Buffer.from(await r.arrayBuffer())
    }
    const expected = await read(reference)
    assert.deepEqual(await read(actual), expected)
    assert.deepEqual(actual.lines, reference.lines)
    bodies.push(JSON.parse(expected))
  }
  assert.equal(actual.stats.stack ?? 0, 0)
  return { bodies, lines: actual.lines }
}

test('stock cookie and combined log bytes match Express on successive requests', async (t) => {
  const setup = (app, stream) => {
    app.use(cookieParser())
    app.use(morgan('combined', { stream }))
    app.get('/items/:id', (req, res) => res.json({ id: req.params.id, cookies: req.cookies }))
    app.get('/maps', (req, res) => res.json({ cookies: req.cookies, signed: req.signedCookies }))
  }
  const { bodies, lines } = await compare(t, setup, [
    ['/items/7?q=1', 'sid=abc; sid=second'],
    ['/maps', 'bad=%zz; q="hi"; j=j:%7B%22a%22%3A1%7D'],
    ['/maps'],
  ])
  assert.deepEqual(bodies, [
    { id: '7', cookies: { sid: 'abc' } },
    { cookies: { bad: '%zz', q: 'hi', j: { a: 1 } }, signed: {} },
    { cookies: {}, signed: {} },
  ])
  assert.equal(lines.length, 3)
})

test('stock secret rotation, decoder and skip decisions stay request-specific', async (t) => {
  const setup = (app, stream) => {
    app.use(cookieParser(['new', 'old'], { decode: (v) => (v === 'next' ? 'changed' : decodeURIComponent(v)) }))
    app.use(morgan('combined', { stream, skip: (req) => req.url === '/skip' }))
    app.get('/:id', (req, res) => res.json({ cookies: req.cookies, signed: req.signedCookies }))
  }
  const sid = encodeURIComponent(`s:${sign('session', 'old')}`)
  const { bodies, lines } = await compare(t, setup, [
    ['/first', 'sid=abc'],
    ['/skip', `sid=next; ok=${sid}; bad=${sid}x`],
  ])
  assert.deepEqual(bodies[1], { cookies: { sid: 'changed' }, signed: { ok: 'session', bad: false } })
  assert.equal(lines.length, 1)
})

test('a Morgan token changed inside the handler affects that same log', async (t) => {
  const original = morgan.url
  t.after(() => {
    morgan.url = original
  })
  const setup = (app, stream) => {
    app.use(cookieParser())
    app.use(morgan('combined', { stream }))
    function replace(id) {
      morgan.token('url', (req, res) => `/inside/${req.cookies.sid}/${res.statusCode}`)
      return id
    }
    app.get('/items/:id', (req, res) => res.json({ id: replace(req.params.id), sid: req.cookies.sid }))
  }
  const actual = await listen(t, express, setup)
  const reference = await listen(t, oracle, setup)
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 2, 3, 4, 5) })
  for (const { base } of [actual, reference]) {
    morgan.url = original
    const r = await fetch(`${base}/items/7`, { headers: { cookie: 'sid=abc' } })
    assert.deepEqual(await r.json(), { id: '7', sid: 'abc' })
  }
  assert.equal(reference.lines.length, 1)
  assert.match(reference.lines[0].toString(), /"GET \/inside\/abc\/200 HTTP\/1.1"/)
  assert.deepEqual(actual.lines, reference.lines)
})
