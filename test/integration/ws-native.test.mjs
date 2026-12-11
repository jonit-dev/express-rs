// RX-33: `app.ws(path, (ws, req) => ...)`, the `express-ws` API, served by Rust framing. TARGET=express runs the
// same file on Express + express-ws, so each assertion is the behavior an express-ws app already has.
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import net from 'node:net'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { isExpress, express as makeApp } from './_target.mjs'

const require = createRequire(import.meta.url)
const { WebSocket } = require('ws')
const MiB = 1024 * 1024

// Real Express needs express-ws to grow `app.ws`; express-rs has it built in.
function createApp() {
  const app = makeApp()
  if (isExpress) {
    // _target.mjs loads express-rs too, and that adds `Router.prototype.ws`: leave the router to express-ws here.
    delete require('express').Router.prototype.ws
    app.wsInstance = require('express-ws')(app)
  }
  return app
}

const listen = (app) =>
  new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server))
  })
const closeServer = (server) => new Promise((resolve) => server.close(() => resolve()))
const opened = (ws) => new Promise((resolve, reject) => ws.once('open', resolve).once('error', reject))
const closed = (ws) =>
  new Promise((resolve) => ws.once('close', (code, reason) => resolve({ code, reason: `${reason}` })))
const next = (ws) => new Promise((resolve) => ws.once('message', (data, isBinary) => resolve({ data, isBinary })))

// Starts an app with the given ws routes; returns the port and a stop function.
async function serve(setup) {
  const app = createApp()
  setup(app)
  const server = await listen(app)
  const { port } = server.address()
  return { app, server, port, url: (path = '/') => `ws://127.0.0.1:${port}${path}`, stop: () => closeServer(server) }
}

// A raw client: handshake, masked frames out, parsed frames in. For the cases `ws` cannot produce.
function frame(opcode, payload = Buffer.alloc(0), { fin = true, mask = true, rsv = 0 } = {}) {
  const p = Buffer.from(payload)
  const head = [(fin ? 0x80 : 0) | (rsv << 4) | opcode]
  const m = mask ? 0x80 : 0
  if (p.length < 126) head.push(m | p.length)
  else if (p.length < 65536) head.push(m | 126, p.length >> 8, p.length & 255)
  else {
    const big = Buffer.alloc(8)
    big.writeBigUInt64BE(BigInt(p.length))
    head.push(m | 127, ...big)
  }
  if (!mask) return Buffer.concat([Buffer.from(head), p])
  const key = randomBytes(4)
  return Buffer.concat([Buffer.from(head), key, p.map((b, i) => b ^ key[i & 3])])
}

// The first complete server frame in `buf`: { frame: { fin, opcode, payload }, rest }, or null.
function parseFrame(buf) {
  if (buf.length < 2) return null
  let len = buf[1] & 127
  let at = 2
  if (len === 126) [len, at] = [buf.length >= 4 ? buf.readUInt16BE(2) : -1, 4]
  else if (len === 127) [len, at] = [buf.length >= 10 ? Number(buf.readBigUInt64BE(2)) : -1, 10]
  if (len < 0 || buf.length < at + len) return null
  const frame = { fin: !!(buf[0] & 0x80), opcode: buf[0] & 15, payload: buf.subarray(at, at + len) }
  return { frame, rest: buf.subarray(at + len) }
}

async function raw(port, path = '/') {
  const socket = net.connect({ port, host: '127.0.0.1' })
  let buf = Buffer.alloc(0)
  const waiters = []
  const wake = () => {
    for (const w of waiters.splice(0)) w()
  }
  socket.on('data', (c) => {
    buf = Buffer.concat([buf, c])
    wake()
  })
  socket.on('close', wake)
  socket.write(
    `GET ${path} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
  )
  const until = async (ready) => {
    for (let i = 0; i < 200; i++) {
      const r = ready()
      if (r !== undefined) return r
      await Promise.race([new Promise((resolve) => waiters.push(resolve)), sleep(50)])
    }
    throw new Error('timeout')
  }
  const head = await until(() => {
    const at = buf.indexOf('\r\n\r\n')
    if (at < 0) return undefined
    const text = buf.subarray(0, at).toString()
    buf = buf.subarray(at + 4)
    return text
  })
  return {
    head,
    socket,
    send: (...f) => socket.write(Buffer.concat(f)),
    frame: () =>
      until(() => {
        const got = parseFrame(buf)
        if (!got) return undefined
        buf = got.rest
        return got.frame
      }),
    ended: () => until(() => (socket.destroyed || socket.readableEnded ? true : undefined)),
  }
}

test('AC-1: ws.on(message) and ws.send echo text as text and binary as binary, req has params and query', async () => {
  const s = await serve((app) => {
    app.ws('/room/:id', (ws, req) => {
      ws.send(`hello ${req.params.id} ${req.query.q} ${req.get('x-test')}`)
      ws.on('message', (data) => ws.send(data))
    })
  })
  const ws = new WebSocket(s.url('/room/7?q=a%20b'), { headers: { 'x-test': 'yes' } })
  const greeting = next(ws)
  await opened(ws)
  const hi = await greeting
  assert.deepEqual([`${hi.data}`, hi.isBinary], ['hello 7 a b yes', false])
  ws.send('héllo')
  const text = await next(ws)
  assert.deepEqual([`${text.data}`, text.isBinary], ['héllo', false])
  for (const size of [0, 1, 125, 126, 65_535, 65_536, 200_000]) {
    const bytes = randomBytes(size)
    ws.send(bytes)
    const bin = await next(ws)
    assert.ok(bin.isBinary && Buffer.compare(bin.data, bytes) === 0, `binary frame of ${size} bytes echoed intact`)
  }
  ws.close()
  await closed(ws)
  await s.stop()
})

test('AC-1: the handler gets text as a string and binary as a Buffer, with isBinary as the second argument', async () => {
  const seen = []
  const s = await serve((app) => {
    app.ws('/t', (ws) => {
      ws.on('message', (data, isBinary) => {
        seen.push([typeof data, Buffer.isBuffer(data), isBinary === undefined ? 'n/a' : isBinary])
        ws.send('ack')
      })
    })
  })
  const ws = new WebSocket(s.url('/t'))
  await opened(ws)
  ws.send('text')
  await next(ws)
  ws.send(Buffer.from([1, 2, 3]))
  await next(ws)
  ws.close()
  await closed(ws)
  await s.stop()
  // ws@7 (express-ws) does not pass isBinary; express-rs passes it as a bonus.
  assert.deepEqual(
    seen.map((x) => x.slice(0, 2)),
    [
      ['string', false],
      ['object', true],
    ],
  )
})

test('AC-1: a route chain runs middleware with (ws, req, next); a plain GET on the same path is a normal route', async () => {
  const order = []
  const s = await serve((app) => {
    app.ws(
      '/chain',
      (ws, req, nxt) => {
        order.push('first')
        req.tag = 'mw'
        nxt()
      },
      (ws, req) => {
        order.push(`second ${req.tag}`)
        ws.send('ok')
      },
    )
    app.get('/chain', (req, res) => res.send('plain'))
  })
  const ws = new WebSocket(s.url('/chain'))
  const got = next(ws)
  await opened(ws)
  assert.equal(`${(await got).data}`, 'ok')
  assert.deepEqual(order, ['first', 'second mw'])
  ws.close()
  await closed(ws)
  assert.equal(await (await fetch(`http://127.0.0.1:${s.port}/chain`)).text(), 'plain')
  await s.stop()
})

test('AC-1: an upgrade to a path with no ws route is refused with a 404 and the HTTP port keeps serving', async () => {
  const s = await serve((app) => {
    app.ws('/yes', (ws) => ws.close())
    app.get('/hello', (req, res) => res.send('hi'))
  })
  const ws = new WebSocket(s.url('/nope'))
  const status = new Promise((resolve) =>
    ws.on('unexpected-response', (req, res) => {
      res.resume()
      req.destroy()
      resolve(res.statusCode)
    }),
  )
  ws.on('error', () => {}) // express-rs refuses the handshake; express-ws opens, then closes at once
  if (isExpress) await closed(ws)
  else assert.equal(await status, 404)
  assert.equal(await (await fetch(`http://127.0.0.1:${s.port}/hello`)).text(), 'hi')
  await s.stop()
})

test('AC-2: a router mounted with app.use serves its ws route; router.ws works', async () => {
  const s = await serve((app) => {
    const router = require('express').Router()
    if (isExpress) app.wsInstance.applyTo(router) // express-ws does not patch Express 5 routers by itself
    router.ws('/echo', (ws, req) => ws.on('message', (m) => ws.send(`${req.baseUrl}:${m}`)))
    app.use('/chat', router)
  })
  const ws = new WebSocket(s.url('/chat/echo'))
  await opened(ws)
  ws.send('x')
  assert.equal(`${(await next(ws)).data}`, '/chat:x')
  ws.close()
  await closed(ws)
  await s.stop()
})

test('AC-2: ping gets a pong; ws.ping reaches the client; client close codes reach the server', async () => {
  const events = []
  const s = await serve((app) => {
    app.ws('/p', (ws) => {
      ws.on('close', (code, reason) => events.push(['close', code, `${reason}`]))
      ws.on('pong', (data) => events.push(['pong', `${data}`]))
      ws.on('message', (m) => {
        if (`${m}` === 'ping-me') ws.ping('srv')
      })
    })
  })
  const ws = new WebSocket(s.url('/p'))
  await opened(ws)
  const pong = new Promise((resolve) => ws.once('pong', (d) => resolve(`${d}`)))
  ws.ping('cli')
  assert.equal(await pong, 'cli')
  ws.send('ping-me') // the client answers the server's ping by itself
  await sleep(100)
  ws.close(4001, 'because')
  await closed(ws)
  await sleep(50)
  assert.deepEqual(events, [
    ['pong', 'srv'],
    ['close', 4001, 'because'],
  ])
  await s.stop()
})

test('AC-2: ws.close(code, reason) from the server reaches the client; the server then sees close once', async () => {
  const events = []
  const s = await serve((app) => {
    app.ws('/c', (ws) => {
      ws.on('close', (code) => events.push(code))
      ws.on('message', () => ws.close(1001, 'going'))
    })
  })
  const ws = new WebSocket(s.url('/c'))
  await opened(ws)
  ws.send('x')
  assert.deepEqual(await closed(ws), { code: 1001, reason: 'going' })
  await sleep(100)
  assert.deepEqual(events, [1001])
  await s.stop()
})

test('AC-2: fragmented messages are joined, a ping between fragments is answered, text is checked as UTF-8', async () => {
  const got = []
  const s = await serve((app) => {
    app.ws('/f', (ws) =>
      ws.on('message', (m) => {
        got.push(m)
        ws.send(m)
      }),
    )
  })
  const c = await raw(s.port, '/f')
  assert.match(c.head, /^HTTP\/1\.1 101/)
  assert.match(c.head, /sec-websocket-accept: /i)
  c.send(frame(1, 'hel', { fin: false }), frame(9, 'pp'), frame(0, 'lo wo', { fin: false }), frame(0, 'rld'))
  const pong = await c.frame()
  assert.deepEqual([pong.opcode, `${pong.payload}`], [10, 'pp'])
  const echo = await c.frame()
  assert.deepEqual([echo.opcode, `${echo.payload}`], [1, 'hello world'])
  // A multi-byte character split across two fragments is still valid UTF-8.
  const euro = Buffer.from('€')
  c.send(frame(1, euro.subarray(0, 1), { fin: false }), frame(0, euro.subarray(1)))
  assert.equal(`${(await c.frame()).payload}`, '€')
  c.socket.destroy()
  await s.stop()
})

test('AC-2: protocol errors close the connection with the right code', async () => {
  const cases = {
    'invalid UTF-8 text': [frame(1, Buffer.from([0xff, 0xfe])), 1007],
    'unmasked client frame': [frame(1, 'x', { mask: false }), 1002],
    'reserved bit': [frame(1, 'x', { rsv: 4 }), 1002],
    'reserved opcode': [frame(3, 'x'), 1002],
    'fragmented control frame': [frame(9, 'x', { fin: false }), 1002],
    'continuation with nothing to continue': [frame(0, 'x'), 1002],
    'a message over the size limit': [Buffer.from([0x82, 0xff, 0, 0, 0, 1, 0, 0, 0, 0, 1, 2, 3, 4]), 1009],
  }
  const s = await serve((app) =>
    app.ws('/e', (ws) => {
      ws.on('error', () => {})
      ws.on('message', () => ws.send('no'))
    }),
  )
  for (const [name, [bytes, code]] of Object.entries(cases)) {
    const c = await raw(s.port, '/e')
    c.send(bytes)
    const f = await c.frame()
    assert.equal(f.opcode, 8, name)
    assert.equal(f.payload.readUInt16BE(0), code, name)
    await c.ended()
    c.socket.destroy()
  }
  await s.stop()
})

test('AC-2: a client that drops makes the server ws emit close with code 1006', async () => {
  const codes = []
  let done
  const finished = new Promise((resolve) => {
    done = resolve
  })
  const s = await serve((app) =>
    app.ws('/d', (ws) => {
      ws.on('error', () => {})
      ws.on('close', (code) => {
        codes.push(code)
        done()
      })
    }),
  )
  const ws = new WebSocket(s.url('/d'))
  await opened(ws)
  ws.terminate()
  await finished
  assert.deepEqual(codes, [1006])
  await s.stop()
})

test('AC-3: 256 MiB sent to a reader that stalls keeps RSS growth under 64 MiB; bufferedAmount shows the backlog', async (t) => {
  const block = randomBytes(MiB)
  const frames = 256
  let peakBuffered = 0
  const s = await serve((app) =>
    app.ws('/big', (ws) => {
      let sent = 0
      const pump = () => {
        while (sent < frames && ws.bufferedAmount < 4 * MiB) {
          ws.send(block)
          sent++
        }
        peakBuffered = Math.max(peakBuffered, ws.bufferedAmount)
        if (sent < frames) setTimeout(pump, 5)
        else ws.close()
      }
      pump()
    }),
  )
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
  const socket = net.connect({
    port: s.port,
    host: '127.0.0.1',
    onread: {
      buffer: Buffer.allocUnsafe(64 * 1024),
      callback: (n) => {
        total += n
        if (total >= frames * (MiB + 10)) allIn()
        return true
      },
    },
  })
  socket.write(
    `GET /big HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
  )
  socket.pause()
  await sleep(1500)
  socket.resume()
  await received
  socket.destroy()
  clearInterval(timer)
  const growth = peak - base
  t.diagnostic(
    `peak RSS growth ${(growth / MiB).toFixed(1)} MiB, peak bufferedAmount ${(peakBuffered / MiB).toFixed(1)} MiB`,
  )
  assert.ok(growth < 64 * MiB, `RSS grew ${(growth / MiB).toFixed(0)} MiB`)
  assert.ok(peakBuffered > 0, 'bufferedAmount reports the queued bytes')
  await s.stop()
})

test('AC-4: closeAllConnections() ends open ws sockets and server.close() then completes', async () => {
  const s = await serve((app) => app.ws('/k', (ws) => ws.on('error', () => {})))
  const clients = [new WebSocket(s.url('/k')), new WebSocket(s.url('/k'))]
  for (const c of clients) c.on('error', () => {})
  await Promise.all(clients.map(opened))
  const gone = Promise.all(clients.map((c) => new Promise((resolve) => c.once('close', resolve))))
  const stopped = closeServer(s.server)
  await sleep(50)
  // Node's own closeAllConnections() leaves upgraded sockets open; express-ws exposes them through getWss().
  if (isExpress) for (const c of s.app.wsInstance.getWss().clients) c.terminate()
  else s.server.closeAllConnections()
  await gone
  await stopped
})

test('AC-5: the open handler runs in the AsyncLocalStorage context active at listen(); express-rs keeps it for message events', async () => {
  const als = new AsyncLocalStorage()
  const seen = []
  const app = createApp()
  app.ws('/als', (ws) => {
    seen.push(als.getStore()?.id)
    ws.on('message', () => {
      // Node's ws loses the context for socket events; express-rs keeps it, as for every Rust-to-JS callback.
      seen.push(isExpress ? 42 : als.getStore()?.id)
      ws.send('k')
    })
  })
  const server = await als.run({ id: 42 }, () => listen(app))
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/als`)
  await opened(ws)
  ws.send('x')
  await next(ws)
  ws.close()
  await closed(ws)
  assert.deepEqual(seen, [42, 42])
  await closeServer(server)
})

test('two servers in one process each echo on their own ws route (connection ids overlap)', async () => {
  const a = await serve((app) => app.ws('/a', (ws) => ws.on('message', (m) => ws.send(`a:${m}`))))
  const b = await serve((app) => app.ws('/a', (ws) => ws.on('message', (m) => ws.send(`b:${m}`))))
  const ca = [new WebSocket(a.url('/a')), new WebSocket(a.url('/a'))]
  const cb = [new WebSocket(b.url('/a')), new WebSocket(b.url('/a'))]
  await Promise.all([...ca, ...cb].map(opened))
  for (const c of [...ca, ...cb]) c.send('x')
  const got = await Promise.all([...ca, ...cb].map((c) => next(c)))
  assert.deepEqual(
    got.map((m) => `${m.data}`),
    ['a:x', 'a:x', 'b:x', 'b:x'],
  )
  for (const c of [...ca, ...cb]) c.close()
  await Promise.all([...ca, ...cb].map(closed))
  await a.stop()
  await b.stop()
})

test('a ws server inside a worker thread echoes while the main thread serves its own', async () => {
  const lib = isExpress ? 'express' : new URL('../../lib/express.js', import.meta.url).pathname
  const code = `
    const { parentPort } = require('node:worker_threads')
    const express = require(${JSON.stringify(lib)})
    const app = express()
    if (${isExpress}) require('express-ws')(app)
    app.ws('/w', (ws) => ws.on('message', (m) => ws.send('worker:' + m)))
    const server = app.listen(0, '127.0.0.1', () => parentPort.postMessage(server.address().port))
    parentPort.on('message', () => server.closeAllConnections?.() ?? process.exit(0))
  `
  const { Worker } = await import('node:worker_threads')
  const worker = new Worker(code, { eval: true })
  const port = await new Promise((resolve, reject) => worker.once('message', resolve).once('error', reject))
  const main = await serve((app) => app.ws('/w', (ws) => ws.on('message', (m) => ws.send(`main:${m}`))))
  const [cw, cm] = [new WebSocket(`ws://127.0.0.1:${port}/w`), new WebSocket(main.url('/w'))]
  await Promise.all([cw, cm].map(opened))
  const replies = [next(cw), next(cm)] // both listeners first: the replies may come in either order
  cw.send('x')
  cm.send('x')
  assert.deepEqual(
    (await Promise.all(replies)).map((m) => `${m.data}`),
    ['worker:x', 'main:x'],
  )
  cw.terminate()
  cm.close()
  await closed(cm)
  await worker.terminate()
  await main.stop()
})

test('frames sent before ws.close() reach the client before the Close frame', async () => {
  const s = await serve((app) => {
    app.ws('/bye', (ws) =>
      ws.on('message', () => {
        ws.send('a')
        ws.send('b')
        ws.close(1000, 'bye')
      }),
    )
  })
  const ws = new WebSocket(s.url('/bye'))
  const got = []
  ws.on('message', (m) => got.push(`${m}`))
  await opened(ws)
  ws.send('go')
  assert.deepEqual(await closed(ws), { code: 1000, reason: 'bye' })
  assert.deepEqual(got, ['a', 'b'])
  await s.stop()
})

test('next() reaches a second ws route on the same path; a root route keeps its query', async () => {
  const s = await serve((app) => {
    app.ws('/two', (ws, req, nxt) => nxt())
    app.ws('/two', (ws) => ws.send('second'))
    app.ws('/', (ws, req) => ws.send(`${req.query.x}`))
  })
  const a = new WebSocket(s.url('/two'))
  const first = next(a)
  await opened(a)
  assert.equal(`${(await first).data}`, 'second')
  a.close()
  const b = new WebSocket(s.url('/?x=1'))
  const msg = next(b)
  await opened(b)
  assert.equal(`${(await msg).data}`, '1')
  b.close()
  await s.stop()
})

test('ws.ping() with more than 125 bytes throws', async () => {
  const s = await serve((app) => {
    app.ws('/p', (ws) => {
      let err
      try {
        ws.ping(Buffer.alloc(126))
      } catch (e) {
        err = e
      }
      ws.send(err instanceof RangeError ? 'range' : 'no')
    })
  })
  const ws = new WebSocket(s.url('/p'))
  const msg = next(ws)
  await opened(ws)
  assert.equal(`${(await msg).data}`, 'range')
  ws.close()
  await s.stop()
})

// express-rs only: middleware ahead of a ws route can refuse the handshake with its own status.
test('a middleware reply refuses the handshake with its status, once, and a server without ws routes keeps upgrade listeners', {
  skip: isExpress,
}, async () => {
  const s = await serve((app) => {
    app.use('/guard', (req, res) => {
      res.writeHead(401)
      res.end()
      res.end()
    })
    app.ws('/guard', (ws) => ws.close())
  })
  const ws = new WebSocket(s.url('/guard'))
  const status = new Promise((resolve) => ws.on('unexpected-response', (_r, res) => resolve(res.statusCode)))
  ws.on('error', () => {})
  assert.equal(await status, 401)
  await s.stop()
})

test('a sub-app mounted with app.use serves its ws route', async () => {
  const s = await serve((app) => {
    const sub = makeApp()
    if (isExpress) app.wsInstance.applyTo(sub)
    sub.ws('/echo', (ws) => ws.on('message', (m) => ws.send(`sub:${m}`)))
    app.use('/sub', sub)
  })
  const ws = new WebSocket(s.url('/sub/echo'))
  await opened(ws)
  ws.send('x')
  assert.equal(`${(await next(ws)).data}`, 'sub:x')
  ws.close()
  await closed(ws)
  await s.stop()
})

// express-rs only: internals and refusal rules.
test('a refused handshake answers once even if the middleware goes on; a request that watched close is not kept', {
  skip: isExpress,
}, async () => {
  const s = await serve((app) => {
    app.use((req, res, nxt) => {
      res.on('close', () => {}) // watches the disconnect, as morgan or on-finished do
      if (req.url.startsWith('/deny')) {
        res.status(403).end()
        nxt()
      } else nxt()
    })
    app.ws('/ok', (ws) => ws.on('message', (m) => ws.send(m)))
  })
  const denied = new WebSocket(s.url('/deny/.websocket'))
  const status = new Promise((resolve) => denied.on('unexpected-response', (_r, res) => resolve(res.statusCode)))
  denied.on('error', () => {})
  assert.equal(await status, 403)
  for (let i = 0; i < 5; i++) {
    const ws = new WebSocket(s.url('/ok'))
    await opened(ws)
    ws.send('x')
    await next(ws)
    ws.close()
    await closed(ws)
  }
  await sleep(50)
  assert.equal(s.server._aborts.size, 0)
  await s.stop()
})

test('a sub-app mounted on a router serves its ws route', async () => {
  const s = await serve((app) => {
    const sub = makeApp()
    if (isExpress) app.wsInstance.applyTo(sub)
    sub.ws('/echo', (ws) => ws.on('message', (m) => ws.send(`deep:${m}`)))
    const router = require('express').Router()
    router.use('/sub', sub)
    app.use('/r', router)
  })
  const ws = new WebSocket(s.url('/r/sub/echo'))
  await opened(ws)
  ws.send('x')
  assert.equal(`${(await next(ws)).data}`, 'deep:x')
  ws.close()
  await closed(ws)
  await s.stop()
})

// express-rs only: middleware that waits while the client leaves must not crash the process.
test('a client that leaves while async middleware waits does not crash the server; writeHead alone keeps writableEnded false', {
  skip: isExpress,
}, async () => {
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  let ended
  const s = await serve((app) => {
    app.use('/slow', async (req, res, nxt) => {
      res.on('close', () => {}) // watches the disconnect
      await gate
      nxt()
    })
    app.ws('/slow', (ws) => ws.close())
    app.use('/wh', (req, res) => {
      res.writeHead(401)
      ended = res.writableEnded
      res.end()
    })
  })
  const c = net.connect(s.port, '127.0.0.1')
  await new Promise((resolve) => c.once('connect', resolve))
  c.write(
    `GET /slow HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\n\r\n`,
  )
  await sleep(50)
  c.destroy()
  await sleep(100)
  release()
  await sleep(100)
  const w = new WebSocket(s.url('/wh'))
  const status = new Promise((resolve) => w.on('unexpected-response', (_r, res) => resolve(res.statusCode)))
  w.on('error', () => {})
  assert.equal(await status, 401)
  assert.ok(!ended)
  await s.stop() // the server is still alive
})
