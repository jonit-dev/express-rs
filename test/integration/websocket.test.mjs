// RX-18: `server.on('upgrade', (req, socket, head))` with a Duplex socket, so `ws` and `socket.io` run on the HTTP port.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import net from 'node:net'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { express, isExpress, onUv } from './_target.mjs'

const require = createRequire(import.meta.url)
const { WebSocket, WebSocketServer } = require('ws')
const { Server: IoServer } = require('socket.io')
const { io: ioClient } = require('socket.io-client')

const MiB = 1024 * 1024

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server))
  })
}

const closeServer = (server) => new Promise((resolve) => server.close(() => resolve()))
const opened = (ws) => new Promise((resolve, reject) => ws.once('open', resolve).once('error', reject))
const nextMessage = (ws) =>
  new Promise((resolve) => ws.once('message', (data, isBinary) => resolve({ data, isBinary })))

test('AC-1/AC-2: ws attached to the HTTP server echoes text and binary frames on the same port', async () => {
  const app = express()
  app.get('/hello', (req, res) => res.send('hi'))
  const server = await listen(app)
  const wss = new WebSocketServer({ server })
  wss.on('connection', (socket) => socket.on('message', (data, isBinary) => socket.send(data, { binary: isBinary })))
  const { port } = server.address()
  const ws = new WebSocket(`ws://127.0.0.1:${port}/chat`)
  await opened(ws)
  ws.send('hello')
  const text = await nextMessage(ws)
  assert.deepEqual([text.data.toString(), text.isBinary], ['hello', false])
  const bytes = randomBytes(200_000) // a 64-bit length frame, larger than one socket read
  ws.send(bytes)
  const bin = await nextMessage(ws)
  assert.ok(bin.isBinary && Buffer.compare(bin.data, bytes) === 0, 'binary frame echoed intact')
  // The same port still serves HTTP.
  const res = await fetch(`http://127.0.0.1:${port}/hello`)
  assert.equal(await res.text(), 'hi')
  ws.close()
  await new Promise((resolve) => ws.once('close', resolve))
  wss.close()
  await closeServer(server)
})

test('the upgrade request reaches the express app only through the upgrade event: req carries url, headers, socket', async () => {
  const server = await listen(express())
  const seen = new Promise((resolve) =>
    server.on('upgrade', (req, socket, head) => {
      resolve({
        url: req.url,
        method: req.method,
        upgrade: req.headers.upgrade,
        remote: socket.remoteAddress,
        sameSocket: req.socket === socket,
        head: head.length,
      })
      socket.destroy()
    }),
  )
  const { port } = server.address()
  const ws = new WebSocket(`ws://127.0.0.1:${port}/a/b?x=1`)
  ws.on('error', () => {})
  const info = await seen
  assert.deepEqual(info, {
    url: '/a/b?x=1',
    method: 'GET',
    upgrade: 'websocket',
    remote: '127.0.0.1',
    sameSocket: true,
    head: 0,
  })
  await closeServer(server)
})

test('a rejected handshake gets its HTTP error response (end() then destroy() flushes before it closes)', async () => {
  const server = await listen(express())
  const wss = new WebSocketServer({ server, verifyClient: () => false })
  const { port } = server.address()
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`)
  const status = await new Promise((resolve) => {
    ws.on('unexpected-response', (req, res) => resolve(res.statusCode))
    ws.on('error', () => {})
  })
  assert.equal(status, 401)
  wss.close()
  await closeServer(server)
})

test('AC-3: a socket.io server on the express-rs server round-trips an event over the websocket transport', async () => {
  const server = await listen(express())
  const io = new IoServer(server)
  io.on('connection', (socket) => socket.on('double', (n, ack) => ack(n * 2)))
  const { port } = server.address()
  const client = ioClient(`http://127.0.0.1:${port}`, { transports: ['websocket'], reconnection: false })
  const got = await client.timeout(3000).emitWithAck('double', 21)
  assert.equal(got, 42)
  client.close()
  await io.close()
})

test('AC-3: socket.io starts on long-polling, upgrades to websocket, and keeps working (app with routes)', async () => {
  const app = express()
  app.get('/hello', (req, res) => res.send('hi')) // a simple route enables the libuv lane's native 404: it must stand aside
  const server = await listen(app)
  const io = new IoServer(server)
  io.on('connection', (socket) => socket.on('double', (n, ack) => ack(n * 2)))
  const { port } = server.address()
  const client = ioClient(`http://127.0.0.1:${port}`, { reconnection: false })
  assert.equal(await client.timeout(3000).emitWithAck('double', 4), 8)
  for (let i = 0; i < 100 && client.io.engine.transport.name !== 'websocket'; i++) await sleep(20)
  assert.equal(client.io.engine.transport.name, 'websocket')
  assert.equal(await client.timeout(3000).emitWithAck('double', 5), 10)
  client.close()
  await io.close()
})

// A raw client: sends the handshake. `onread` reuses one buffer, so the client adds no garbage to the RSS reading.
function rawClient(port, onread) {
  const socket = net.connect({ port, host: '127.0.0.1', onread })
  socket.write(
    `GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
  )
  return socket
}

test('AC-4: a 256 MiB send to a stalled reader keeps RSS growth under 64 MiB; every byte arrives', async (t) => {
  const block = randomBytes(MiB)
  const frames = 256
  const server = await listen(express())
  const wss = new WebSocketServer({ server })
  wss.on('connection', async (socket) => {
    for (let i = 0; i < frames; i++) await new Promise((resolve) => socket.send(block, { binary: true }, resolve))
    socket.close()
  })
  const { port } = server.address()
  globalThis.gc?.()
  const base = process.memoryUsage.rss()
  let peak = base
  const timer = setInterval(() => {
    peak = Math.max(peak, process.memoryUsage.rss())
  }, 20)
  let total = 0
  let allIn
  const received = new Promise((resolve) => {
    allIn = resolve
  })
  const client = rawClient(port, {
    buffer: Buffer.allocUnsafe(64 * 1024),
    callback: (n) => {
      total += n
      if (total >= frames * (MiB + 10)) allIn() // every frame has a 10-byte header (64-bit length)
      return true
    },
  })
  client.pause()
  await sleep(2000) // the server has 256 MiB on offer and nobody reads
  client.resume()
  await received
  client.destroy()
  clearInterval(timer)
  const growth = peak - base
  t.diagnostic(`peak RSS growth ${(growth / MiB).toFixed(1)} MiB, ${(total / MiB).toFixed(1)} MiB received`)
  assert.ok(growth < 64 * MiB, `RSS grew ${(growth / MiB).toFixed(0)} MiB`)
  wss.close()
  await closeServer(server)
})

test('AC-4: a client that drops makes the server socket emit end and close', async () => {
  const server = await listen(express())
  const events = []
  const done = new Promise((resolve) =>
    server.on('upgrade', (req, socket) => {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n')
      socket.on('data', () => {})
      socket.on('end', () => {
        events.push('end')
        socket.end() // like a Node http socket, it is half-open: the app ends its side
      })
      socket.on('close', () => {
        events.push('close')
        resolve()
      })
    }),
  )
  const { port } = server.address()
  const client = rawClient(port)
  await new Promise((resolve) => client.once('data', resolve))
  client.end() // a clean FIN
  await done
  assert.deepEqual(events, ['end', 'close'])
  await closeServer(server)
})

test('end() then destroy() on finish: the reply arrives and the server closes the connection by itself', async () => {
  const server = await listen(express())
  server.on('upgrade', (req, socket) => {
    socket.once('finish', socket.destroy)
    socket.end('HTTP/1.1 400 Bad Request\r\ncontent-length: 0\r\n\r\n')
  })
  const { port } = server.address()
  const client = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true })
  client.write('GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n') // and never ends or reads on
  let text = ''
  client.on('data', (c) => {
    text += c
  })
  const ended = new Promise((resolve) => client.once('end', () => resolve('ended')))
  assert.equal(await Promise.race([ended, sleep(3000).then(() => 'still open')]), 'ended')
  assert.match(text, /^HTTP\/1\.1 400 /)
  // The client still holds its side open, yet the server socket is closed: close() has nothing left to wait for.
  assert.equal(
    await Promise.race([closeServer(server).then(() => 'drained'), sleep(2000).then(() => 'stuck')]),
    'drained',
  )
  client.destroy()
})

test('a client that leaves before the upgrade listener runs does not crash the server', async () => {
  const server = await listen(express())
  let calls = 0
  server.on('upgrade', (req, socket) => {
    calls++
    socket.on('error', () => {})
    socket.destroy()
  })
  const { port } = server.address()
  const client = net.connect(port, '127.0.0.1')
  await new Promise((resolve) => client.once('connect', resolve))
  client.write('GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
  client.end()
  // Block this thread so the server side sees the request and the FIN before JS can run the listener.
  for (const until = performance.now() + 300; performance.now() < until; );
  await sleep(100)
  assert.ok(calls <= 1)
  const res = await fetch(`http://127.0.0.1:${port}/`) // still alive
  assert.equal(res.status, 404)
  client.destroy()
  await closeServer(server)
})

test('terminate() on a socket whose peer reads nothing ends the connection (server.close() drains)', async () => {
  const server = await listen(express())
  const wss = new WebSocketServer({ server })
  const connected = new Promise((resolve) => wss.once('connection', resolve))
  const { port } = server.address()
  const client = rawClient(port)
  client.pause() // reads nothing: the server's send queue and the TCP buffers fill up
  const ws = await connected
  const block = randomBytes(MiB)
  for (let i = 0; i < 64; i++) ws.send(block, { binary: true })
  await sleep(300)
  ws.terminate()
  const drained = closeServer(server).then(() => 'drained')
  assert.equal(await Promise.race([drained, sleep(3000).then(() => 'stuck')]), 'drained')
  client.destroy()
  wss.close()
})

test('terminate() settles every write callback still queued behind a stalled peer', async () => {
  const server = await listen(express())
  const wss = new WebSocketServer({ server })
  const connected = new Promise((resolve) => wss.once('connection', resolve))
  const { port } = server.address()
  const client = rawClient(port)
  client.pause()
  const ws = await connected
  const block = randomBytes(MiB)
  let settled = 0
  for (let i = 0; i < 64; i++) ws.send(block, { binary: true }, () => settled++)
  await sleep(300)
  ws.terminate()
  for (let i = 0; i < 100 && settled < 64; i++) await sleep(20)
  assert.equal(settled, 64)
  client.destroy()
  wss.close()
  await closeServer(server)
})

test('input sent with the peer FIN is read in full by a slow reader after the app ended its side', async () => {
  const server = await listen(express())
  const got = new Promise((resolve) =>
    server.on('upgrade', async (req, socket) => {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n')
      socket.end()
      let total = 0
      try {
        for await (const chunk of socket) {
          total += chunk.length
          await sleep(100) // the connection is over (peer FIN) while the reader is still busy
        }
        resolve(total)
      } catch (err) {
        resolve(err.code)
      }
    }),
  )
  const { port } = server.address()
  const client = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true })
  client.write('GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
  await new Promise((resolve) => client.once('data', resolve))
  client.write(Buffer.alloc(1000, 1))
  await sleep(50)
  client.end(Buffer.alloc(1000, 2))
  assert.equal(await Promise.race([got, sleep(3000).then(() => 'lost')]), 2000)
  client.destroy()
  await closeServer(server)
})

test('many small writes cross several read windows in order, also across a pause', async () => {
  const server = await listen(express())
  const total = 3000
  const size = 100
  const got = new Promise((resolve) =>
    server.on('upgrade', (req, socket) => {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n')
      socket.on('end', () => socket.end())
      const check = counter(socket, size, total, resolve)
      socket.on('data', check)
    }),
  )
  const { port } = server.address()
  const client = net.connect({ port, host: '127.0.0.1' })
  client.write('GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
  await new Promise((resolve) => client.once('data', resolve))
  for (let i = 0; i < total; i++) {
    client.write(Buffer.alloc(size, i % 251))
    if (i % 500 === 499) await sleep(5)
  }
  assert.equal(await Promise.race([got, sleep(5000).then(() => 'stuck')]), true)
  client.destroy()
  await closeServer(server)
})

// A data listener that checks the stream is `size`-byte records filled with their index mod 251, and pauses once.
function counter(socket, size, total, done) {
  let seen = 0
  let paused = false
  let ordered = true
  return (chunk) => {
    for (const byte of chunk) {
      if (byte !== Math.floor(seen / size) % 251) ordered = false
      seen++
    }
    if (!paused && seen > 100_000) {
      paused = true
      socket.pause()
      setTimeout(() => socket.resume(), 200)
    }
    if (seen === total * size) done(ordered)
  }
}

test('writes of odd sizes keep their order when the peer reads late (direct write, then queue)', async () => {
  const server = await listen(express())
  const chunks = 1500
  const size = 5003
  server.on('upgrade', (req, socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n')
    socket.on('error', () => {})
    let n = 0
    const next = () => {
      while (n < chunks) {
        const chunk = Buffer.alloc(size)
        for (let i = 0; i < size; i++) chunk[i] = (n * size + i) % 251
        n++
        if (!socket.write(chunk)) return void socket.once('drain', next)
      }
      socket.end()
    }
    next()
  })
  const { port } = server.address()
  const client = net.connect({ port, host: '127.0.0.1' })
  client.pause() // the peer reads nothing for a while: the send buffers fill and writes queue up
  client.write('GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
  await sleep(400)
  const head = Buffer.from('HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n')
  let seen = -head.length
  let ordered = true
  client.on('data', (chunk) => {
    for (const byte of chunk) {
      if (seen >= 0 && byte !== seen % 251) ordered = false
      seen++
    }
  })
  const ended = new Promise((resolve) => client.once('end', resolve))
  client.resume()
  await Promise.race([ended, sleep(5000)])
  assert.equal(seen, chunks * size)
  assert.ok(ordered, 'bytes arrived out of order')
  client.destroy()
  await closeServer(server)
})

test('a client reset closes a socket nobody reads from', async () => {
  const server = await listen(express())
  const closed = new Promise((resolve) =>
    server.on('upgrade', (req, socket) => {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n')
      socket.pause() // no reader: the server is not pulling input
      socket.on('error', () => {})
      socket.on('close', () => resolve('closed'))
    }),
  )
  const { port } = server.address()
  const client = net.connect({ port, host: '127.0.0.1' })
  client.write('GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
  await new Promise((resolve) => client.once('data', resolve))
  client.resetAndDestroy()
  assert.equal(await Promise.race([closed, sleep(3000).then(() => 'never closed')]), 'closed')
  await closeServer(server)
})

test('a write error after the peer half-closed still closes the server socket', async () => {
  const server = await listen(express())
  const closed = new Promise((resolve) =>
    server.on('upgrade', (req, socket) => {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n')
      socket.on('data', () => {})
      socket.on('error', () => {})
      socket.on('close', () => resolve('closed'))
      // The app keeps its side open after the peer's FIN (half-open), then writes into a connection that is gone.
      socket.on('end', () => {
        const timer = setInterval(() => socket.write('x'), 20)
        socket.on('close', () => clearInterval(timer))
      })
    }),
  )
  const { port } = server.address()
  const client = rawClient(port)
  await new Promise((resolve) => client.once('data', resolve))
  client.end()
  await sleep(100)
  client.resetAndDestroy()
  assert.equal(await Promise.race([closed, sleep(3000).then(() => 'never closed')]), 'closed')
  await closeServer(server)
})

test('a close listener on the upgrade request leaves no abort watch behind', async () => {
  const server = await listen(express())
  const seen = new Promise((resolve) =>
    server.on('upgrade', (req, socket) => {
      req.on('close', () => {})
      socket.on('error', () => {})
      resolve(server._aborts?.size ?? 0) // express-rs keeps a map of watched requests; Node has none
      socket.destroy()
    }),
  )
  const { port } = server.address()
  const client = rawClient(port)
  client.on('error', () => {})
  assert.equal(await seen, 0)
  client.destroy()
  await closeServer(server)
})

test('a client reset closes the server socket with an error', async () => {
  const server = await listen(express())
  const done = new Promise((resolve) =>
    server.on('upgrade', (req, socket) => {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n')
      socket.on('data', () => {})
      socket.on('error', () => {})
      socket.on('close', resolve)
    }),
  )
  const { port } = server.address()
  const client = rawClient(port)
  await new Promise((resolve) => client.once('data', resolve))
  client.resetAndDestroy()
  await done
  await closeServer(server)
})

test('bytes sent right behind the handshake (head) reach the socket intact and in order', async () => {
  const server = await listen(express())
  const got = new Promise((resolve) =>
    server.on('upgrade', (req, socket, head) => {
      const chunks = [head]
      socket.on('data', (c) => chunks.push(c))
      socket.on('end', () => {
        resolve(Buffer.concat(chunks))
        socket.end()
      })
      socket.on('error', () => {})
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n')
    }),
  )
  const { port } = server.address()
  const payload = randomBytes(300_000)
  const client = net.connect(port, '127.0.0.1')
  client.on('error', () => {})
  client.write(`GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`)
  client.write(payload)
  client.end()
  const body = await got
  assert.equal(createHash('sha256').update(body).digest('hex'), createHash('sha256').update(payload).digest('hex'))
  await closeServer(server)
})

test('no upgrade listener: the request is not an upgrade (Express answers, as it did before)', async () => {
  const app = express()
  app.get('/x', (req, res) => res.send('plain'))
  const server = await listen(app)
  const { port } = server.address()
  const res = await fetch(`http://127.0.0.1:${port}/x`, { headers: { connection: 'close' } })
  assert.equal(await res.text(), 'plain')
  await closeServer(server)
})

const UPGRADE = 'GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'
const SWITCH = 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n'

test('closeAllConnections() closes an open upgraded socket (close event)', async () => {
  const server = await listen(express())
  const closed = new Promise((resolve) =>
    server.on('upgrade', (req, socket) => {
      socket.write(SWITCH)
      socket.on('error', () => {})
      socket.on('close', () => resolve('closed'))
      socket.on('data', () => {
        server.closeAllConnections()
        if (isExpress) socket.destroy() // Node's own closeAllConnections() leaves upgraded sockets open
      })
    }),
  )
  const client = net.connect({ port: server.address().port, host: '127.0.0.1' })
  client.on('error', () => {})
  client.write(UPGRADE)
  await new Promise((resolve) => client.once('data', resolve))
  client.write('x')
  assert.equal(await Promise.race([closed, sleep(3000).then(() => 'never closed')]), 'closed')
  client.destroy()
  await closeServer(server)
})

// A hang here would freeze the test process itself, so the scenario runs in a child with a time limit.
test('a data listener that destroys the socket and calls closeAllConnections() does not spin the loop', () => {
  const lib = isExpress ? 'express' : fileURLToPath(new URL('../../lib/express.js', import.meta.url))
  const code = `
    const net = require('node:net')
    const lib = require(${JSON.stringify(lib)})
    const app = lib()
    if (!${isExpress}) app[Symbol.for('express-rs.lane')] = ${JSON.stringify(onUv ? 'uv' : 'tokio')}
    const server = app.listen(0, '127.0.0.1', () => {
      const client = net.connect({ port: server.address().port, host: '127.0.0.1' })
      client.on('error', () => {})
      client.write(${JSON.stringify(UPGRADE)})
      client.once('data', () => client.write('x'))
    })
    server.on('upgrade', (req, socket) => {
      socket.write(${JSON.stringify(SWITCH)})
      socket.on('error', () => {})
      socket.on('data', () => {
        socket.destroy()
        server.closeAllConnections()
        setTimeout(() => process.exit(0), 200)
      })
    })
  `
  const run = spawnSync(process.execPath, ['-e', code], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    timeout: 8000,
  })
  assert.equal(run.status, 0, `the child ended by itself (signal ${run.signal})`)
})
