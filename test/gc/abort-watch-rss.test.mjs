// RX-16: 10k requests watching res 'close' (morgan/on-finished style) must not leak TSFNs, Request handles, or RSS.
import assert from 'node:assert/strict'
import http from 'node:http'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import v8 from 'node:v8'
import vm from 'node:vm'
import { express, isExpress } from '../integration/_target.mjs'

const require = createRequire(import.meta.url)

function getOne(base, path, agent) {
  return new Promise((resolve, reject) => {
    const req = http.get(`${base}${path}`, { agent }, (res) => {
      res.resume()
      res.on('end', () => resolve(res.statusCode))
    })
    req.on('error', reject)
  })
}

async function runBatch(base, count, concurrency, agent) {
  for (let i = 0; i < count; i += concurrency) {
    const n = Math.min(concurrency, count - i)
    const codes = await Promise.all(Array.from({ length: n }, () => getOne(base, '/ping', agent)))
    for (const c of codes) assert.equal(c, 200)
  }
}

function exposeGc() {
  v8.setFlagsFromString('--expose-gc')
  return vm.runInNewContext('gc')
}

async function settleGc(gc) {
  if (isExpress) {
    gc()
    await sleep(50)
    return 0
  }
  const { liveRequestCount } = require('../../index.js')
  let live = -1
  for (let i = 0; i < 50 && live !== 0; i++) {
    gc()
    await sleep(20)
    live = liveRequestCount()
  }
  return live
}

test('10k requests with res.on("close") keep abort map empty, 0 live handles, and bounded RSS', async () => {
  const gc = exposeGc()
  const app = express()
  app.use((req, res, next) => {
    res.on('close', () => {})
    next()
  })
  app.get('/ping', (req, res) => {
    res.setHeader('x-http-version', `${req.httpVersionMajor}.${req.httpVersionMinor}`)
    res.json({ ok: true })
  })
  const server = await new Promise((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', (err) => (err ? reject(err) : resolve(s)))
  })
  const base = `http://127.0.0.1:${server.address().port}`
  const agent = new http.Agent({ keepAlive: true, maxSockets: 64 })
  try {
    await runBatch(base, 200, 50, agent)
    await settleGc(gc)
    const rssBefore = process.memoryUsage().rss
    await runBatch(base, 10_000, 100, agent)
    const growthMiB = (process.memoryUsage().rss - rssBefore) / (1024 * 1024)
    const live = await settleGc(gc)
    assert.ok(growthMiB < 80, `RSS grew by ${growthMiB.toFixed(1)} MiB (limit 80 MiB)`)
    if (!isExpress) {
      assert.equal(live, 0, `expected 0 live requests after GC, got ${live}`)
      assert.equal(server._aborts?.size, 0, `expected server._aborts.size === 0, got ${server._aborts?.size}`)
    }
  } finally {
    agent.destroy()
    await new Promise((resolve) => server.close(resolve))
  }
})

test('late watchAbort on an already-disconnected request fires asynchronously and keeps _aborts empty', {
  skip: isExpress,
}, async () => {
  const app = express()
  let asyncFired = false
  let syncFired = null
  let abortsDuring = -1
  app.get('/late', async (req, res) => {
    await sleep(100)
    let afterAttach = false
    res.on('close', () => {
      asyncFired = true
      syncFired = !afterAttach
    })
    abortsDuring = res.req._server._aborts.size
    afterAttach = true
    await sleep(50)
    res.end()
  })
  const server = await new Promise((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', (err) => (err ? reject(err) : resolve(s)))
  })
  try {
    const client = http.get(`http://127.0.0.1:${server.address().port}/late`)
    client.on('error', () => {})
    setTimeout(() => client.destroy(), 20)
    await sleep(250)
    assert.equal(asyncFired, true)
    assert.equal(syncFired, false)
    assert.equal(abortsDuring, 0)
    assert.equal(server._aborts.size, 0)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('second server.close() while draining does not drop in-flight abort notifications', async () => {
  const app = express()
  let resClosed = false
  let entered
  const atHandler = new Promise((r) => (entered = r))
  app.get('/hold', (req, res) => {
    res.on('close', () => {
      resClosed = true
    })
    entered()
  })
  const server = await new Promise((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', (err) => (err ? reject(err) : resolve(s)))
  })
  try {
    const client = http.get(`http://127.0.0.1:${server.address().port}/hold`)
    client.on('error', () => {})
    await atHandler
    let firstErr
    let secondErr
    const p1 = new Promise((r) =>
      server.close((e) => {
        firstErr = e
        r()
      }),
    )
    const p2 = new Promise((r) =>
      server.close((e) => {
        secondErr = e
        r()
      }),
    )
    await sleep(20)
    server.closeAllConnections()
    await Promise.all([p1, p2])
    await sleep(20)
    assert.equal(secondErr?.code, 'ERR_SERVER_NOT_RUNNING')
    assert.equal(firstErr, undefined)
    assert.equal(resClosed, true, 'in-flight res close must still fire after second server.close()')
  } finally {
    server.closeAllConnections()
  }
})

test('watchAbort after request future already finished (204 flushHeaders) leaves _aborts empty', {
  skip: isExpress,
}, async () => {
  const app = express()
  let fired = false
  let abortsWhileHandlerOpen = -1
  let markDone
  const handlerDone = new Promise((r) => {
    markDone = r
  })
  app.get('/204', async (req, res) => {
    res.statusCode = 204
    res.flushHeaders()
    await sleep(60)
    res.on('close', () => {
      fired = true
    })
    abortsWhileHandlerOpen = res.req._server._aborts.size
    await sleep(20)
    res.end()
    markDone()
  })
  const server = await new Promise((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', (err) => (err ? reject(err) : resolve(s)))
  })
  try {
    const code = await getOne(`http://127.0.0.1:${server.address().port}`, '/204')
    await handlerDone
    assert.equal(code, 204)
    assert.equal(fired, false)
    assert.equal(abortsWhileHandlerOpen, 0, 'done request must not stay pinned in server._aborts before end()')
    assert.equal(server._aborts.size, 0)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})
