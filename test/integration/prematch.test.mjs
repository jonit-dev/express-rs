// RX-15: route pre-match. Express tests route layers one by one; express-rs skips the layers a
// path cannot match. These tests pin Express semantics that the skip must keep (both targets).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { express, isExpress, start } from './_target.mjs'

const get = async (base, path, init) => {
  const r = await fetch(base + path, init)
  return { status: r.status, text: await r.text(), allow: r.headers.get('allow') }
}

function manyRoutes(app) {
  for (let i = 0; i < 50; i++) app.get(`/r${i}/:id`, (req, res) => res.send(`r${i}:${req.params.id}`))
}

test('pre-match keeps order, next("route"), case, trailing slash, OPTIONS and 404', async () => {
  const app = express()
  manyRoutes(app)
  app.get('/users/:id', (req, res, next) => (req.params.id === 'skip' ? next('route') : res.send(`a:${req.params.id}`)))
  app.get('/users/skip', (req, res) => res.send('literal after param'))
  app.get('/users/:name', (req, res) => res.send(`b:${req.params.name}`))
  app.post('/users/:id', (req, res) => res.send('post'))
  app.get('/files/*path', (req, res) => res.send(`splat:${[].concat(req.params.path).join('/')}`))
  app.get(/^\/re\/(\d+)$/, (req, res) => res.send(`re:${req.params[0]}`))
  const s = await start(app)
  try {
    assert.equal((await get(s.base, '/r49/7')).text, 'r49:7')
    assert.equal((await get(s.base, '/R49/7')).text, 'r49:7') // case-insensitive by default
    assert.equal((await get(s.base, '/r49/7/')).text, 'r49:7') // non-strict trailing slash
    assert.equal((await get(s.base, '/users/1')).text, 'a:1')
    assert.equal((await get(s.base, '/users/skip')).text, 'literal after param') // next('route')
    assert.equal((await get(s.base, '/files/a/b')).text, 'splat:a/b')
    assert.equal((await get(s.base, '/re/12')).text, 're:12')
    assert.equal((await get(s.base, '/r49//7')).status, 404)
    assert.equal((await get(s.base, '/r49')).status, 404)
    assert.equal((await get(s.base, '/nope/1')).status, 404)
    const opt = await get(s.base, '/users/1', { method: 'OPTIONS' })
    assert.equal(opt.allow, 'GET, HEAD, POST')
  } finally {
    await s.close()
  }
})

test('pre-match follows a req.url rewrite made by middleware', async () => {
  const app = express()
  app.use((req, res, next) => {
    if (req.url === '/old/5') req.url = '/r3/5'
    next()
  })
  manyRoutes(app)
  const s = await start(app)
  try {
    assert.equal((await get(s.base, '/old/5')).text, 'r3:5')
  } finally {
    await s.close()
  }
})

test('pre-match works in a mounted router and with routes added after listen', async () => {
  const app = express()
  const api = express.Router({ caseSensitive: true })
  manyRoutes(api)
  app.use('/api', api)
  const s = await start(app)
  try {
    assert.equal((await get(s.base, '/api/r10/x')).text, 'r10:x')
    assert.equal((await get(s.base, '/api/R10/x')).status, 404) // caseSensitive router
    app.get('/late/:id', (req, res) => res.send(`late:${req.params.id}`))
    api.get('/later/:id', (req, res) => res.send(`later:${req.params.id}`))
    assert.equal((await get(s.base, '/late/1')).text, 'late:1')
    assert.equal((await get(s.base, '/api/later/2')).text, 'later:2')
  } finally {
    await s.close()
  }
})

test('pre-match skips layers: a late route in 1,000 is tested once, not 1,000 times', { skip: isExpress }, async () => {
  const app = express()
  for (let i = 0; i < 1000; i++) app.get(`/r${i}/:id`, (req, res) => res.send(String(i)))
  const s = await start(app)
  try {
    const proto = Object.getPrototypeOf(app.router.stack[0])
    const real = proto.match
    let calls = 0
    proto.match = function (path) {
      calls++
      return real.call(this, path)
    }
    try {
      assert.equal((await get(s.base, '/r987/42')).text, '987')
    } finally {
      proto.match = real
    }
    assert.ok(calls <= 2, `Layer.prototype.match ran ${calls} times`)
  } finally {
    await s.close()
  }
})
