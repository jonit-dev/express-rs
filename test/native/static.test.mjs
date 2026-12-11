import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { express, isExpress, start } from '../integration/_target.mjs'
import { rawGet } from './_helpers.mjs'

const jsCalls = isExpress ? () => 0 : createRequire(import.meta.url)('../../index.js').jsDispatchCount
const root = fileURLToPath(new URL('./fixtures/public', import.meta.url))

function makeApp() {
  const app = express()
  const seen = { js: 0 }
  app.use(express.static(root))
  app.use('/assets', express.static(root, { maxAge: '1d', immutable: true }))
  app.use((req, res, next) => {
    seen.js++
    next()
  })
  app.get('/fallback', (req, res) => res.send('fallback'))
  return { app, seen }
}

test('AC-1: static hit: bytes, Content-Type, ETag; If-None-Match gives 304; no JS on native', async () => {
  const { app, seen } = makeApp()
  const s = await start(app)
  try {
    const before = jsCalls()
    let r = await fetch(`${s.base}/hello.txt`)
    assert.equal(r.status, 200)
    assert.equal(await r.text(), 'hello static\n')
    assert.equal(r.headers.get('content-type'), 'text/plain; charset=utf-8')
    assert.match(r.headers.get('etag'), /^W\/"d-[0-9a-f]+"$/)
    assert.ok(r.headers.get('last-modified'))
    assert.equal(r.headers.get('cache-control'), 'public, max-age=0')
    assert.equal(r.headers.get('accept-ranges'), 'bytes')
    assert.equal(r.headers.get('x-powered-by'), 'Express')
    const etag = r.headers.get('etag')

    // fetch adds Cache-Control: no-cache to conditional requests (Fetch spec), which defeats 304.
    const cond = await rawGet(s.base, '/hello.txt', { 'If-None-Match': etag })
    assert.equal(cond.status, 304)
    assert.ok(!cond.text.includes('hello static'))

    r = await fetch(`${s.base}/style.css`, { method: 'HEAD' })
    assert.equal(r.status, 200)
    assert.equal(r.headers.get('content-type'), 'text/css; charset=utf-8')
    assert.equal(r.headers.get('content-length'), '20')

    r = await fetch(`${s.base}/assets/hello.txt`)
    assert.equal(r.headers.get('cache-control'), 'public, max-age=86400, immutable')
    assert.equal(await r.text(), 'hello static\n')

    if (!isExpress) assert.equal(jsCalls() - before, 0, 'native static hits never enter JS')

    r = await fetch(`${s.base}/fallback`)
    assert.equal(await r.text(), 'fallback')
    if (!isExpress) assert.equal(seen.js, 1)

    r = await fetch(`${s.base}/.secret`)
    assert.equal(r.status, 404)
    await r.arrayBuffer()

    r = await fetch(`${s.base}/sub`, { redirect: 'manual' })
    assert.equal(r.status, 301)
    assert.equal(r.headers.get('location'), '/sub/')
    await r.arrayBuffer()
    r = await fetch(`${s.base}/sub/`)
    assert.equal(await r.text(), '<h1>sub</h1>\n')
  } finally {
    await s.close()
  }
})

test('AC-2: traversal paths return 403 or 404 and never read outside the root', async () => {
  const { app } = makeApp()
  const s = await start(app)
  try {
    for (const path of [
      '/../outside.txt',
      '/..%2f..%2foutside.txt',
      '/%2e%2e/outside.txt',
      '/%2e%2e%2foutside.txt',
      '/sub/..%2f..%2foutside.txt',
      '/..%5coutside.txt',
      '/assets/../../outside.txt',
      '/hello.txt%00.css',
      '/..%2f..%2fetc/passwd',
    ]) {
      const r = await rawGet(s.base, path)
      assert.ok([400, 403, 404].includes(r.status), `${path} -> ${r.status}`)
      assert.ok(!r.text.includes('OUTSIDE-ROOT') && !r.text.includes('root:'), `${path} leaked`)
    }
  } finally {
    await s.close()
  }
})

test('only listeners serving native files receive a MIME table, once across mounts', { skip: isExpress }, async (t) => {
  const { RustServer, UvServer } = createRequire(import.meta.url)('../../index.js')
  const server = process.env.LANE === 'uv' ? UvServer : RustServer
  if (!server) return t.skip('lane unavailable')
  const types = t.mock.method(server.prototype, 'setMimeTypes')
  const app = express()
  app.use(express.json())
  app.get('/ping', (_req, res) => res.json({ ok: true }))
  const api = await start(app)
  await api.close()
  assert.equal(types.mock.callCount(), 0)
  const files = await start(makeApp().app)
  await files.close()
  assert.equal(types.mock.callCount(), 1)
})
