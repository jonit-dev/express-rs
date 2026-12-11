import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { after, test } from 'node:test'
import { promisify } from 'node:util'

const require = createRequire(import.meta.url)
const { createServer } = require('../lib/bridge.js')

const app = createServer({ timeoutMs: 300 })
app.route('GET', '/users/:id', (req, res) => {
  res.json({ id: Number(req.params.id), x: req.query.x })
})
app.route('GET', '/throws', () => {
  throw new Error('boom')
})
app.route('GET', '/rejects', async () => {
  throw new Error('async boom')
})
app.route('GET', '/silent', () => {})
const port = app.listen(0)
const base = `http://127.0.0.1:${port}`
after(() => app.close())

test('AC-1: param and query reach JS and JSON comes back', async () => {
  const r = await fetch(`${base}/users/42?x=1`)
  assert.equal(r.status, 200)
  assert.match(r.headers.get('content-type'), /application\/json/)
  assert.deepEqual(await r.json(), { id: 42, x: '1' })
})

// Alpine's and Windows' curl may lack HTTP/2 (or ship no curl at all).
test('AC-2: HTTP/2 prior knowledge gets the same response', async (t) => {
  const curlVersion = await promisify(execFile)('curl', ['--version']).then(
    (r) => r.stdout,
    () => '',
  )
  if (!/HTTP2/.test(curlVersion)) return t.skip('curl with HTTP/2 not installed')
  // async: a sync exec would block the event loop that runs the handler
  const { stdout: out } = await promisify(execFile)('curl', [
    '-s',
    '--http2-prior-knowledge',
    '-w',
    '\n%{http_version}',
    `${base}/users/7?x=y`,
  ])
  const [body, version] = out.trim().split('\n')
  assert.equal(version, '2')
  assert.deepEqual(JSON.parse(body), { id: 7, x: 'y' })
})

test('AC-3: throwing, rejecting and silent handlers return 500, server lives', async () => {
  for (const path of ['/throws', '/rejects', '/silent']) {
    const r = await fetch(`${base}${path}`)
    assert.equal(r.status, 500, path)
    await r.arrayBuffer()
  }
  const ok = await fetch(`${base}/users/1`)
  assert.equal(ok.status, 200)
})

test('unknown route returns 404', async () => {
  const r = await fetch(`${base}/nope`)
  assert.equal(r.status, 404)
})
