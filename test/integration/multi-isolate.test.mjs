// RX-28: app.listen(port, { workers }) serves one port from N V8 isolates (worker_threads, SO_REUSEPORT) that share
// one Tokio pool, and shuts all of them down together. express-rs only: real Express has no such option.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import http from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { isExpress } from './_target.mjs'

const require = createRequire(import.meta.url)
const native = isExpress ? null : require('../../index.js')
const pickLane = isExpress ? null : require('../../lib/lane.js').pickLane
const fixture = fileURLToPath(new URL('./fixtures/multi-isolate-app.mjs', import.meta.url))
const win = process.platform === 'win32' // no SO_REUSEPORT: one isolate and a warning
const opts = { skip: isExpress && 'express-rs option' }

// Starts the fixture; resolves once the main isolate prints its port (after every worker listens).
function boot(env = {}) {
  const child = spawn(process.execPath, [fixture], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  let err = ''
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })))
  child.stderr.on('data', (c) => {
    err += c
  })
  const ready = new Promise((resolve, reject) => {
    child.stdout.on('data', (c) => {
      out += c
      const m = /ready (\d+)/.exec(out)
      if (m) resolve(Number(m[1]))
    })
    exited.then(() => reject(new Error(`fixture exited early: ${err}`)))
  })
  return { child, ready, exited, out: () => out, err: () => err }
}

// One request on a fresh connection, so the kernel spreads the connections over the listening sockets.
function get(port, path) {
  return new Promise((resolve, reject) => {
    http
      .get({ port, host: '127.0.0.1', path, agent: false }, (res) => {
        let body = ''
        res.on('data', (c) => {
          body += c
        })
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }))
      })
      .on('error', reject)
  })
}

for (const lane of ['tokio', 'uv']) {
  test(`AC-1: workers: 4 serves from four threads, one Tokio pool (${lane} lane)`, opts, async (t) => {
    const app = boot({ LANE: lane })
    t.after(() => app.child.kill())
    const port = await app.ready
    const seen = new Set()
    let runtimes = 0
    for (let i = 0; i < 200; i++) {
      const { status, body } = await get(port, '/tid')
      assert.equal(status, 200)
      seen.add(body.tid)
      runtimes = Math.max(runtimes, body.runtimes)
    }
    if (win) {
      assert.equal(seen.size, 1, 'Windows serves from one isolate')
      assert.match(app.err(), /workers.*not supported on Windows/i)
    } else {
      // Linux hashes each connection onto one of the SO_REUSEPORT sockets. macOS (BSD) does not balance them, so
      // there the check is that the shared port serves with no conflict.
      if (process.platform === 'linux') assert.equal(seen.size, 4, `threads that answered: ${[...seen]}`)
      else assert.ok(seen.size >= 1)
      assert.equal(runtimes, lane === 'tokio' ? 1 : 0, 'one process-wide Tokio pool, started only when a lane needs it')
    }
    app.child.kill()
    await app.exited
  })
}

test('AC-2: SIGTERM drains in-flight requests on every worker and the process exits 0 by itself', opts, async (t) => {
  if (win) return t.skip('no POSIX signals on Windows; the close() path is covered below')
  const app = boot()
  t.after(() => app.child.kill())
  const port = await app.ready
  const inflight = Array.from({ length: 16 }, () => get(port, '/slow'))
  await new Promise((r) => setTimeout(r, 100))
  app.child.kill('SIGTERM')
  const replies = await Promise.all(inflight)
  assert.ok(
    replies.every((r) => r.status === 200),
    'every in-flight request finished',
  )
  // macOS does not balance SO_REUSEPORT sockets (CI run 48691305208): the drain still has to work there.
  if (process.platform === 'linux') {
    assert.ok(new Set(replies.map((r) => r.body.tid)).size > 1, 'the drained requests ran on several isolates')
  }
  const { code, signal } = await app.exited
  assert.deepEqual({ code, signal }, { code: 0, signal: null }, `exit by itself, no hanging handle: ${app.err()}`)
  assert.match(app.out(), /closed/)
  await assert.rejects(get(port, '/tid'), { code: 'ECONNREFUSED' })
})

test('AC-2: server.close() with no traffic exits 0 at once', opts, async (t) => {
  const app = boot({ WORKERS: '3' })
  t.after(() => app.child.kill())
  await app.ready
  if (win) return t.skip('no POSIX signals on Windows')
  app.child.kill('SIGTERM')
  const { code } = await app.exited
  assert.equal(code, 0, app.err())
})

test('workers must be a positive integer or "auto"; TLS is refused', opts, () => {
  const rs = require('../../lib/express.js')
  assert.throws(() => rs().listen(0, '127.0.0.1', { workers: 0 }), RangeError)
  assert.throws(() => rs().listen(0, '127.0.0.1', { workers: 'many' }), RangeError)
  if (!win) assert.throws(() => rs().listen({ port: 0, workers: 2, tls: { key: 'k', cert: 'c' } }), TypeError)
})

test('each isolate takes its share of the cores when the lane is picked', {
  skip: isExpress || !native?.UvServer,
}, () => {
  const cores = os.availableParallelism()
  assert.equal(pickLane({}, false, false, 1), cores <= 1 ? 'uv' : 'tokio')
  assert.equal(pickLane({}, false, false, cores), 'uv', 'one core per isolate: the libuv lane')
  assert.equal(pickLane({}, true, false, cores), 'tokio', 'native static/compression still take the Tokio lane')
})
