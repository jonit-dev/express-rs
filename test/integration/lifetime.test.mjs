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

test('200 listen/close cycles on one port: no EADDRINUSE, threads stay bounded', async () => {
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
