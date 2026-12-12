// RX-09: server.close() drains, does not block, and can be forced; SIGTERM shutdown exits clean.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import http from 'node:http'
import { createRequire } from 'node:module'
import net from 'node:net'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { runqueueWaitMs } from './_lag.mjs'
import { express, isExpress } from './_target.mjs'

const require = createRequire(import.meta.url)
const { WebSocket, WebSocketServer } = require('ws')

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server))
  })
}

function get(port, path) {
  return new Promise((resolve, reject) => {
    http
      .get({ port, host: '127.0.0.1', path, agent: false }, (res) => {
        let body = ''
        res.on('data', (c) => {
          body += c
        })
        res.on('end', () => resolve({ status: res.statusCode, body, at: performance.now() }))
      })
      .on('error', reject)
  })
}

function refused(port) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1')
    s.on('connect', () => {
      s.destroy()
      resolve(false)
    })
    s.on('error', (e) => resolve(e.code === 'ECONNREFUSED'))
  })
}

// The drain lasts DRAIN ms. close() must return at once: the time the thread spent waiting for a CPU is host load
// and is taken out, but a real blocking wait (sleep, join, condvar) of 20 ms or more stays in the number and fails.
const DRAIN = 800

test('AC-1/AC-2: close() returns at once, refuses new connections, drains the in-flight request, then calls back', async () => {
  let endedAt = 0
  let started
  const handlerRan = new Promise((resolve) => (started = resolve))
  const app = express()
  app.get('/slow', async (req, res) => {
    started() // close() must see the request in flight, whatever the host load did to the client
    await sleep(DRAIN)
    endedAt = performance.now()
    res.send('done')
  })
  const server = await listen(app)
  const { port } = server.address()
  const inflight = get(port, '/slow')
  await handlerRan
  let closedAt = 0
  const t0 = performance.now()
  const wait0 = runqueueWaitMs()
  server.close(() => {
    closedAt = performance.now()
  })
  const wait1 = runqueueWaitMs()
  const took = performance.now() - t0 - (wait1 - wait0)
  assert.ok(took < 20, `close() blocked ${took.toFixed(2)} ms`)
  assert.equal(await refused(port), true, 'a new connection is refused')
  const r = await inflight
  assert.deepEqual([r.status, r.body], [200, 'done'])
  for (let i = 0; i < 500 && !closedAt; i++) await sleep(10)
  assert.ok(closedAt >= endedAt, 'close callback ran after the handler ended the in-flight response')
})

test('AC-3: closeAllConnections() ends a stuck request and an SSE stream; each res emits close, then server close', async () => {
  const closes = []
  let stuckRan
  const stuck = new Promise((resolve) => (stuckRan = resolve))
  const app = express()
  app.get('/stuck', (req, res) => {
    res.on('close', () => closes.push('stuck'))
    stuckRan()
  })
  app.get('/sse', (req, res) => {
    res.on('close', () => closes.push('sse'))
    res.setHeader('content-type', 'text/event-stream')
    res.write('data: x\n\n')
  })
  const server = await listen(app)
  const { port } = server.address()
  const ignore = (p) => p.catch(() => {})
  ignore(get(port, '/stuck'))
  await new Promise((resolve) =>
    http.get({ port, host: '127.0.0.1', path: '/sse', agent: false }, resolve).on('error', () => {}),
  )
  await stuck
  let serverClosed = false
  server.close(() => {
    serverClosed = true
  })
  await sleep(100)
  assert.equal(serverClosed, false, 'close waits for the open requests')
  server.closeAllConnections()
  await sleep(200)
  assert.deepEqual(closes.sort(), ['sse', 'stuck'])
  assert.equal(serverClosed, true)
})

test('AC-5: SIGTERM → server.close(): the in-flight request succeeds and the process exits 0 soon after', {
  skip: process.platform === 'win32' && 'Windows has no SIGTERM: kill() ends the process at once',
}, async () => {
  const lib = isExpress ? 'express' : fileURLToPath(new URL('../../lib/express.js', import.meta.url))
  const code = `
    const express = require(${JSON.stringify(lib)})
    const app = express()
    app.get('/slow', (req, res) => setTimeout(() => res.send('ok'), 300))
    const server = app.listen(0, '127.0.0.1', () => console.log(String(server.address().port)))
    process.on('SIGTERM', () => server.close())
  `
  const child = spawn(process.execPath, ['-e', code], { cwd: fileURLToPath(new URL('../..', import.meta.url)) })
  const port = await new Promise((resolve) => child.stdout.once('data', (d) => resolve(Number(String(d).trim()))))
  const exited = new Promise((resolve) => child.on('exit', (c) => resolve({ code: c, at: performance.now() })))
  const inflight = get(port, '/slow')
  await sleep(50)
  child.kill('SIGTERM')
  const r = await inflight
  assert.deepEqual([r.status, r.body], [200, 'ok'])
  const exit = await Promise.race([exited, sleep(3000).then(() => ({ code: 'still running' }))])
  if (exit.code === 'still running') child.kill('SIGKILL')
  assert.equal(exit.code, 0)
  assert.ok(exit.at - r.at < 1000, `exited ${(exit.at - r.at).toFixed(0)} ms after the last response`)
})

// agy RX-09 gate #1: close() must not cut a request that is still receiving its body.
test('close() while a JSON body is still arriving: the request completes with 200', async () => {
  const app = express()
  app.use(express.json())
  app.post('/order', (req, res) => res.json({ got: req.body.n }))
  const server = await listen(app)
  const { port } = server.address()
  const body = JSON.stringify({ n: 42, pad: 'x'.repeat(40) })
  const reply = await new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1', async () => {
      s.write(
        `POST /order HTTP/1.1\r\nhost: x\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\n\r\n`,
      )
      s.write(body.slice(0, 10))
      await sleep(50)
      server.close()
      await sleep(50)
      s.write(body.slice(10))
    })
    let got = ''
    s.on('data', (c) => {
      got += c
    })
    s.on('close', () => resolve(got))
    s.on('error', () => {})
    setTimeout(() => s.destroy(), 2000)
  })
  assert.match(reply, /^HTTP\/1\.1 200/)
  assert.match(reply, /"got":42/)
})

test('closeIdleConnections() closes an idle keep-alive socket and leaves a busy one alone', async () => {
  const app = express()
  app.get('/ok', (req, res) => res.send('ok'))
  app.get('/slow', async (req, res) => {
    await sleep(300)
    res.send('done')
  })
  const server = await listen(app)
  const { port } = server.address()
  const open = (path) =>
    new Promise((resolve) => {
      const s = net.connect(port, '127.0.0.1', () => s.write(`GET ${path} HTTP/1.1\r\nhost: x\r\n\r\n`))
      const sock = { got: '', closedAt: 0 }
      s.on('data', (c) => {
        sock.got += c
      })
      s.on('close', () => {
        sock.closedAt = performance.now()
      })
      s.on('error', () => {})
      resolve(sock)
    })
  try {
    const idle = await open('/ok')
    const busy = await open('/slow')
    await sleep(100)
    const t0 = performance.now()
    server.closeIdleConnections()
    await sleep(100)
    assert.ok(idle.closedAt > 0 && idle.closedAt - t0 < 100, 'the idle connection closed at once')
    assert.equal(busy.closedAt, 0, 'the busy connection stays open')
    await sleep(400)
    assert.match(busy.got, /^HTTP\/1\.1 200[\s\S]*done$/)
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

// RX-18 AC-5. Node's closeAllConnections() skips upgraded sockets (they leave the http parser's list), so on
// TARGET=express the app ends its WebSockets itself; express-rs ends them through closeAllConnections().
const endSockets = (wss) => {
  if (isExpress) for (const c of wss.clients) c.terminate()
}

test('RX-18 AC-5: close() waits for an open WebSocket; closeAllConnections() ends it and close calls back', async () => {
  const server = await listen(express())
  const wss = new WebSocketServer({ server })
  const { port } = server.address()
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`)
  const closed = new Promise((resolve) => ws.once('close', resolve))
  await new Promise((resolve) => ws.once('open', resolve))
  let calledBack = false
  server.close(() => {
    calledBack = true
  })
  await sleep(150)
  assert.equal(calledBack, false, 'close() waits for the open WebSocket, as Node does')
  server.closeAllConnections()
  endSockets(wss)
  await closed
  await sleep(100)
  assert.equal(calledBack, true, 'close called back once the WebSocket was gone')
  wss.close()
})

test('RX-18 AC-5: SIGTERM with an open WebSocket: the socket closes and the process exits 0 soon after', {
  skip: process.platform === 'win32' && 'Windows has no SIGTERM: kill() ends the process at once',
}, async () => {
  const lib = isExpress ? 'express' : fileURLToPath(new URL('../../lib/express.js', import.meta.url))
  const code = `
    const express = require(${JSON.stringify(lib)})
    const { WebSocketServer } = require('ws')
    const server = express().listen(0, '127.0.0.1', () => console.log(String(server.address().port)))
    const wss = new WebSocketServer({ server })
    wss.on('connection', (ws) => ws.on('message', (m) => ws.send(m)))
    process.on('SIGTERM', () => {
      server.close()
      server.closeAllConnections()
      if (${isExpress}) for (const c of wss.clients) c.terminate()
    })
  `
  const child = spawn(process.execPath, ['-e', code], { cwd: fileURLToPath(new URL('../..', import.meta.url)) })
  const port = await new Promise((resolve) => child.stdout.once('data', (d) => resolve(Number(String(d).trim()))))
  const exited = new Promise((resolve) => child.on('exit', (c) => resolve(c)))
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`)
  const closed = new Promise((resolve) => ws.once('close', resolve))
  ws.on('error', () => {})
  await new Promise((resolve) => ws.once('open', resolve))
  ws.send('ping')
  await new Promise((resolve) => ws.once('message', resolve))
  child.kill('SIGTERM')
  const outcome = await Promise.race([closed.then(() => 'closed'), sleep(3000).then(() => 'open')])
  assert.equal(outcome, 'closed', 'the client saw its WebSocket close')
  const exit = await Promise.race([exited, sleep(3000).then(() => 'still running')])
  if (exit === 'still running') child.kill('SIGKILL')
  assert.equal(exit, 0)
})
