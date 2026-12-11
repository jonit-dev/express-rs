// RX-11 Phase 1: a Rust panic must not kill the Node process.
// Needs a test-hooks build: `npx napi build --platform --features test-hooks`.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { express, isExpress, start } from './_target.mjs'

const native = isExpress ? {} : createRequire(import.meta.url)('../../index.js')
const skip = isExpress
  ? 'a Rust panic does not exist on real Express'
  : typeof native.__panic !== 'function' && 'needs a test-hooks build: npx napi build --platform --features test-hooks'

test('AC-1: a panic in an export throws ERR_RX_PANIC and the next request is served', { skip }, async () => {
  assert.throws(
    () => native.__panic('export'),
    (e) => e instanceof Error && e.code === 'ERR_RX_PANIC' && /test-hooks/.test(e.message),
  )
  const app = express()
  app.get('/', (req, res) => res.send('up'))
  const s = await start(app)
  try {
    assert.equal(await (await fetch(`${s.base}/`)).text(), 'up')
  } finally {
    await s.close()
  }
})

test('AC-1: an ordinary native error keeps its own code', { skip }, () => {
  const server = new native.RustServer()
  server.listen(0, '127.0.0.1')
  try {
    assert.throws(
      () => server.listen(0, '127.0.0.1'),
      (e) => e.code !== 'ERR_RX_PANIC' && /already listening/.test(e.message),
    )
  } finally {
    server.close()
  }
})

test('AC-2: a panic during request handling reaches the error middleware', { skip }, async () => {
  const app = express()
  app.get('/boom', () => native.__panic('export'))
  app.use((err, req, res, next) => res.status(418).json({ code: err.code, isError: err instanceof Error }))
  const s = await start(app)
  try {
    const r = await fetch(`${s.base}/boom`)
    assert.equal(r.status, 418)
    assert.deepEqual(await r.json(), { code: 'ERR_RX_PANIC', isError: true })
    assert.equal((await fetch(`${s.base}/boom`)).status, 418, 'the server survives a repeat')
  } finally {
    await s.close()
  }
})

test('AC-3: a panic in a connection task is a 500; 1,000 parallel requests still succeed', { skip }, async () => {
  const app = express()
  app.get('/ok', (req, res) => res.send('ok'))
  const s = await start(app)
  try {
    native.__panic('connection') // arms the hook: the next request's connection task panics
    const hit = await fetch(`${s.base}/ok`)
    assert.equal(hit.status, 500)
    const all = await Promise.all(Array.from({ length: 1000 }, () => fetch(`${s.base}/ok`)))
    assert.equal(all.filter((r) => r.status === 200).length, 1000)
  } finally {
    await s.close()
  }
})

test('the panic guard keeps every native class whole (BatchQueue from setFallback)', { skip: isExpress }, () => {
  const server = new native.RustServer()
  const queue = server.setFallback(() => {})
  server.close() // drops the handler, so its TSFN no longer holds the event loop
  assert.ok(queue instanceof native.BatchQueue, 'the class export was replaced by a guarded function')
  assert.deepEqual(queue.take(), [])
})
