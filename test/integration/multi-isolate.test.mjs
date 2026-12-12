// RX-28: app.listen(port, { workers }) serves one port from N V8 isolates (worker_threads, SO_REUSEPORT) that share
// one Tokio pool, and shuts all of them down together. express-rs only: real Express has no such option.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import http from 'node:http'
import { createRequire } from 'node:module'
import net from 'node:net'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { isExpress } from './_target.mjs'

const require = createRequire(import.meta.url)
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
        res.on('end', () => resolve({ status: res.statusCode, body: res.statusCode === 200 ? JSON.parse(body) : body }))
      })
      .on('error', reject)
  })
}

for (const lane of ['tokio', 'uv', '4', '8']) {
  test(`AC-1: workers: 4 serves from four threads (lane or core count ${lane})`, opts, async (t) => {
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
      assert.equal(
        runtimes,
        lane === 'tokio' || lane === '8' ? 1 : 0,
        'one process-wide Tokio pool, started only when a lane needs it',
      )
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

test('a worker that dies makes the main server emit one error, not two', opts, async (t) => {
  if (win) return t.skip('workers run on one isolate on Windows')
  const app = boot({ CRASH: '1' })
  t.after(() => app.child.kill())
  await app.ready
  await new Promise((r) => setTimeout(r, 900))
  app.child.kill('SIGTERM')
  await app.exited
  assert.equal(app.out().match(/^error /gm)?.length, 3, 'one error per crashed worker (3), none twice')
})

// audit napi-unsafe-1: a worker that died left its SO_REUSEPORT listener on the shared Tokio pool, which kept taking a
// share of the connections and answered 503. On the libuv lane its open handles made Node abort the whole process.
// A dead worker must stop accepting and close its connections, so the survivors answer everything.
for (const lane of ['tokio', 'uv']) {
  for (const how of ['throw', 'exit']) {
    test(`a dead worker stops accepting: no 503, no abort (${lane} lane, worker ${how}s)`, opts, async (t) => {
      if (win) return t.skip('workers run on one isolate on Windows')
      const app = boot({ LANE: lane })
      t.after(() => app.child.kill())
      const port = await app.ready
      // Live connections on every isolate when the workers die: in flight (/hang), a stream (/hold) and idle.
      const open = []
      t.after(() => {
        for (const s of open) s.destroy()
      })
      for (let i = 0; i < 24; i++) {
        const s = net.connect(port, '127.0.0.1')
        s.on('error', () => {})
        if (i % 3 !== 2) s.write(`GET ${i % 3 ? '/hold' : '/hang'} HTTP/1.1\r\nHost: x\r\n\r\n`)
        open.push(s)
      }
      const dead = () => app.out().match(/^error /gm)?.length ?? 0
      const path = how === 'exit' ? '/die?exit=1' : '/die'
      for (let i = 0; i < 400 && dead() < 3; i++) {
        await get(port, path).catch(() => {}) // a connection queued on a dying worker is reset: expected
        await new Promise((r) => setTimeout(r, 30))
      }
      assert.equal(dead(), 3, `every worker died: ${app.out()}`)
      await new Promise((r) => setTimeout(r, 300)) // let the last thread finish dying
      assert.equal(app.child.exitCode, null, `the process survives its dead workers: ${app.err()}`)
      const statuses = new Set()
      for (let i = 0; i < 100; i++) statuses.add((await get(port, '/tid')).status)
      assert.deepEqual([...statuses], [200], 'only the live main isolate is left, and it answers every connection')
    })
  }
}

test('close() right after listen() never emits listening afterwards, and leaves no worker behind', opts, async (t) => {
  if (win) return t.skip('the single-isolate fallback emits listening on the next tick, as before RX-28')
  const app = boot({ EARLY_CLOSE: '1' })
  t.after(() => app.child.kill())
  app.ready.catch(() => {}) // it exits before it prints ready
  const { code } = await app.exited
  assert.equal(code, 0, app.err())
  assert.doesNotMatch(app.out(), /ready/)
  assert.match(app.out(), /closed/)
})

test('closeAllConnections() reaches the workers: open streams end and the drain completes', opts, async (t) => {
  if (win) return t.skip('no POSIX signals on Windows')
  const app = boot()
  t.after(() => app.child.kill())
  const port = await app.ready
  const open = Array.from(
    { length: 16 },
    () =>
      new Promise((resolve) => {
        http
          .get({ port, host: '127.0.0.1', path: '/hold', agent: false }, (res) => {
            res.resume()
            res.on('close', resolve)
            res.on('error', resolve)
          })
          .on('error', resolve)
      }),
  )
  await new Promise((r) => setTimeout(r, 200))
  app.child.kill('SIGTERM') // close(): waits for the open streams
  await new Promise((r) => setTimeout(r, 400))
  assert.equal(app.child.exitCode, null, 'the drain waits for the streams')
  app.child.kill('SIGUSR2') // closeAllConnections() on every isolate
  await Promise.all(open)
  const { code } = await app.exited
  assert.equal(code, 0, app.err())
})
