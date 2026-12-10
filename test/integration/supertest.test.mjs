import assert from 'node:assert/strict'
import { test } from 'node:test'
import request from 'supertest'
import { express } from './_target.mjs'

function build() {
  const app = express()
  const api = express.Router()
  const users = express.Router({ mergeParams: true })
  users.get('/:id', (req, res) => {
    res.json({ baseUrl: req.baseUrl, path: req.path, params: req.params, query: req.query })
  })
  api.use('/v:ver/users', users)
  app.use('/api', api)
  app
    .route('/item')
    .get((req, res) => res.set('X-Got', req.get('X-Probe') ?? 'none').send('got'))
    .post(express.json(), (req, res) => res.status(201).json({ echo: req.body }))
  app.get('/go', (req, res) => res.redirect('/item'))
  app.get('/boom', () => {
    throw new Error('boom')
  })
  const sub = express()
  sub.set('who', 'sub')
  sub.get('/hello', (req, res) => res.send(`${req.app.get('who')} ${req.baseUrl} ${req.app.mountpath}`))
  app.use('/sub', sub)
  app.get('/sub/fall', (req, res) => res.send(`parent ${req.get('x-a')} ${res.get('x-powered-by')}`))
  return app
}

// Same assertions for supertest(app) (Node http path) and supertest(app.listen(0)) (Rust path).
async function exercise(agent) {
  let r = await agent().get('/api/v2/users/42?x=1&y=a').expect(200)
  assert.deepEqual(r.body, {
    baseUrl: '/api/v2/users',
    path: '/42',
    params: { ver: '2', id: '42' },
    query: { x: '1', y: 'a' },
  })

  r = await agent().get('/item').set('X-Probe', 'hi').expect(200)
  assert.equal(r.headers['x-got'], 'hi')
  assert.equal(r.headers['x-powered-by'], 'Express')
  assert.match(r.headers.etag, /^W\//)
  assert.equal(r.text, 'got')

  r = await agent()
    .post('/item')
    .send({ a: [1, 2] })
    .expect(201)
  assert.deepEqual(r.body, { echo: { a: [1, 2] } })

  r = await agent().get('/go').redirects(0).expect(302)
  assert.equal(r.headers.location, '/item')

  await agent().get('/nope').expect(404)
  await agent().get('/boom').expect(500)

  r = await agent().get('/sub/hello').expect(200)
  assert.equal(r.text, 'sub /sub /sub')

  // a mounted app that does not match hands back to the parent with the parent's prototypes
  r = await agent().get('/sub/fall').set('X-A', 'a').expect(200)
  assert.equal(r.text, 'parent a Express')
}

test('AC-5: supertest(app) serves the routing tests', async () => {
  const app = build()
  await exercise(() => request(app))
})

test('AC-5: supertest(app.listen(0)) serves the routing tests', async () => {
  const server = build().listen(0)
  try {
    await exercise(() => request(server))
  } finally {
    await new Promise((r) => server.close(r))
  }
})
