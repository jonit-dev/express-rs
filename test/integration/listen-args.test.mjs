// audit express-drift-1 + workers-2: app.listen() must bind what the caller asked for, or refuse.
// Every Node listen signature is checked against node:http (TARGET=express); the ones express-rs cannot serve throw.
import assert from 'node:assert/strict'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { express, isExpress } from './_target.mjs'

const closed = (server) => new Promise((resolve) => server.close(() => resolve()))
const listening = (server) => new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject))

async function freePort() {
  const probe = net.createServer()
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const { port } = probe.address()
  await closed(probe)
  return port
}

test('listen(port[, host[, backlog]]) and listen(port, cb) bind the asked TCP port', async () => {
  const forms = [
    (p, cb) => [p, '127.0.0.1', cb],
    (p, cb) => [p, '127.0.0.1', 128, cb],
    (p, cb) => [String(p), '127.0.0.1', cb],
    (p, cb) => [p, cb],
    (p, cb) => [{ port: p, host: '127.0.0.1', backlog: 128, exclusive: false, ipv6Only: false }, cb],
    (p, cb) => [{ port: String(p), host: '127.0.0.1' }, cb],
  ]
  for (const [i, form] of forms.entries()) {
    const port = await freePort()
    const server = await new Promise((resolve, reject) => {
      const s = express().listen(...form(port, () => resolve(s)))
      s.once('error', reject)
    })
    try {
      assert.equal(server.address().port, port, `form ${i}`)
      assert.equal(server.address().family === 'IPv4' || server.address().family === 'IPv6', true, `form ${i}`)
    } finally {
      await closed(server)
    }
  }
})

test('listen() with no port or a null port binds an ephemeral port', async () => {
  for (const args of [[], [undefined], [null], [0]]) {
    const server = express().listen(...args)
    await listening(server)
    try {
      assert.ok(server.address().port > 0, JSON.stringify(args))
    } finally {
      await closed(server)
    }
  }
})

test('a port outside 0..65535 throws ERR_SOCKET_BAD_PORT like Node', () => {
  for (const port of [-1, 65536, 1.5, '70000', NaN, '', ' ', '   ']) {
    assert.throws(() => express().listen(port), { name: 'RangeError', code: 'ERR_SOCKET_BAD_PORT' }, String(port))
  }
})

test('Node itself serves a unix socket path (the reference for the refusals below)', { skip: !isExpress }, async () => {
  const sock = path.join(os.tmpdir(), `rx-listen-${process.pid}.sock`)
  const server = express().listen(sock)
  await listening(server)
  assert.equal(server.address(), sock)
  await closed(server)
})

test('a path, pipe name, fd or handle throws ERR_RX_UNSUPPORTED_LISTEN and binds nothing', { skip: isExpress }, () => {
  const sock = path.join(os.tmpdir(), `rx-listen-${process.pid}.sock`)
  const handle = net.createServer()
  const cases = [
    ['path string', [sock]],
    ['pipe name', ['\\\\.\\pipe\\rx-listen']],
    ['relative name', ['app.sock']],
    ['path with cb', [sock, () => {}]],
    ['{ path }', [{ path: sock }]],
    ['{ path } with workers', [{ path: sock, workers: 2 }]],
    ['{ path } with port', [{ port: 0, path: sock }]],
    ['{ fd }', [{ fd: 3 }]],
    ['{ fd: 0 }', [{ fd: 0 }]],
    ['handle object', [handle]],
    ['{ _handle }', [{ _handle: {} }]],
    ['port then { path }', [0, { path: sock }]],
    ['{ readableAll }', [{ port: 0, readableAll: true }]],
    ['{ writableAll }', [{ port: 0, writableAll: true }]],
    ['{ ipv6Only: true }', [{ port: 0, ipv6Only: true }]],
    ['boolean port', [true]],
    ['function-less object port', [{ port: {} }]],
  ]
  for (const [label, args] of cases) {
    assert.throws(() => express().listen(...args), { code: 'ERR_RX_UNSUPPORTED_LISTEN' }, label)
  }
})

test('an invalid signal throws ERR_INVALID_ARG_TYPE before anything binds', () => {
  for (const signal of [{}, 'abort', 1, null]) {
    assert.throws(() => express().listen({ port: 0, signal }), { code: 'ERR_INVALID_ARG_TYPE' }, String(signal))
  }
})

test('listen({ signal }) closes the server on abort, and an aborted signal binds nothing', async () => {
  const ac = new AbortController()
  const server = express().listen({ port: 0, host: '127.0.0.1', signal: ac.signal })
  await listening(server)
  const done = new Promise((resolve) => server.once('close', resolve))
  ac.abort()
  await done
  assert.equal(server.listening, false)

  const aborted = new AbortController()
  aborted.abort()
  const never = express().listen({ port: 0, host: '127.0.0.1', signal: aborted.signal })
  never.on('listening', () => assert.fail('an aborted signal must not bind'))
  await new Promise((resolve) => never.once('close', resolve))
  assert.equal(never.listening, false)
  assert.equal(never.address(), null)
})
