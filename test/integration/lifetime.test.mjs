import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { isExpress } from './_target.mjs'

const entry = isExpress ? 'express' : fileURLToPath(new URL('../../lib/express.js', import.meta.url))

test('a server whose listen() result is dropped keeps serving after GC', async () => {
  const script = `
    const app = require(${JSON.stringify(entry)})()
    app.get('/', (req, res) => res.send('alive'))
    // Port 0 and this.address(): Express calls the listen callback with this = server.
    app.listen(0, '127.0.0.1', async function () {
      const url = 'http://127.0.0.1:' + this.address().port + '/'
      globalThis.gc()
      await new Promise((r) => setTimeout(r, 50))
      globalThis.gc()
      const body = await (await fetch(url)).text()
      console.log(body)
      process.exit(0)
    })
  `
  // nothing references the returned server; only the event loop can keep it alive
  const { stdout } = await promisify(execFile)(process.execPath, ['--expose-gc', '-e', script], {
    timeout: 10000,
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
  })
  assert.equal(stdout.trim(), 'alive')
})

test('200 listen/close cycles on one port: no EADDRINUSE, threads stay bounded', {
  skip: process.platform !== 'linux' && 'reads the thread count from /proc/self/status',
}, async () => {
  const { express } = await import('./_target.mjs')
  const { readFileSync } = await import('node:fs')
  const threads = () => Number(/Threads:\s+(\d+)/.exec(readFileSync('/proc/self/status', 'utf8'))[1])
  // A port the OS just handed out: a fixed one can collide with another test's ephemeral port.
  const { createServer } = await import('node:net')
  const probe = createServer().listen(0, '127.0.0.1')
  await new Promise((resolve) => probe.once('listening', resolve))
  const { port } = probe.address()
  await new Promise((resolve) => probe.close(resolve))
  const app = express()
  app.get('/', (req, res) => res.send('ok'))
  let peak = 0
  for (let i = 0; i < 200; i++) {
    const server = await new Promise((resolve, reject) => {
      const s = app.listen(port, '127.0.0.1', (err) => (err ? reject(err) : resolve(s)))
    })
    if (i % 50 === 0) assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), 'ok')
    await new Promise((r) => server.close(() => r()))
    peak = Math.max(peak, threads())
  }
  assert.ok(peak < 64, `peak threads ${peak}`)
})

// RX-20 AC-5: req/res kept after the response never show another request's data (no object reuse).
test('req/res kept past the response keep their own data under 1,000 parallel requests', async () => {
  const { express, start } = await import('./_target.mjs')
  const { setTimeout: sleep } = await import('node:timers/promises')
  const kept = []
  const app = express()
  app.get('/k/:id', (req, res) => {
    res.locals.id = req.params.id
    res.json({ id: req.params.id })
    kept.push(
      sleep(20).then(() => ({
        id: req.params.id,
        seen: [req.params.id, req.headers['x-id'], req.query.q, res.locals.id, req.originalUrl],
      })),
    )
  })
  const s = await start(app)
  try {
    await Promise.all(
      Array.from({ length: 1000 }, (_, i) =>
        fetch(`${s.base}/k/${i}?q=${i}`, { headers: { 'x-id': String(i) } }).then((r) => r.json()),
      ),
    )
    const all = await Promise.all(kept)
    assert.equal(all.length, 1000)
    for (const { id, seen } of all) assert.deepEqual(seen, [id, id, id, id, `/k/${id}?q=${id}`])
  } finally {
    await s.close()
  }
})
