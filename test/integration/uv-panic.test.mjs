// RX-21 AC-6: a Rust panic in a libuv callback must end only that connection, never the process.
// Needs a test-hooks build: `npx napi build --platform --features test-hooks` (skips cleanly without it).
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import net from 'node:net'
import { test } from 'node:test'
import { isExpress, start } from './_target.mjs'

const require = createRequire(import.meta.url)
const native = isExpress ? {} : require('../../index.js')
const skip = isExpress
  ? 'a Rust panic does not exist on real Express'
  : !native.UvServer
    ? 'the libuv lane is not built on this platform'
    : typeof native.__panic !== 'function' &&
      'needs a test-hooks build: npx napi build --platform --features test-hooks'

const uvApp = () => {
  const app = Object.assign(require('../../lib/express.js')(), { [Symbol.for('express-rs.uvLane')]: true })
  app.get('/ok', (req, res) => res.send('ok'))
  return app
}

// Sends one request and resolves with everything the server sent before it closed the socket.
const exchange = (port, conn = 'close') =>
  new Promise((resolve, reject) => {
    const c = net.connect(port, '127.0.0.1', () =>
      c.write(`GET /ok HTTP/1.1\r\nHost: x\r\nConnection: ${conn}\r\n\r\n`),
    )
    let data = ''
    c.on('data', (d) => (data += d))
    c.on('error', () => {}) // a reset is a closed connection too
    c.on('close', () => resolve(data))
    setTimeout(() => reject(new Error(`connection still open: ${JSON.stringify(data)}`)), 5000).unref()
  })

async function thousandRequests(base) {
  const all = await Promise.all(Array.from({ length: 1000 }, () => fetch(`${base}/ok`)))
  assert.equal(all.filter((r) => r.status === 200).length, 1000)
  await Promise.all(all.map((r) => r.text()))
}

test('AC-6: a panic in a read callback closes only that connection; 1,000 parallel requests succeed', {
  skip,
}, async () => {
  const s = await start(uvApp())
  const port = Number(new URL(s.base).port)
  // A keep-alive connection that lives through the panic.
  const bystander = net.connect(port, '127.0.0.1')
  const reply = () => new Promise((r) => bystander.once('data', (d) => r(String(d))))
  const ask = () => bystander.write('GET /ok HTTP/1.1\r\nHost: x\r\n\r\n')
  try {
    ask()
    assert.match(await reply(), /^HTTP\/1\.1 200 /)
    native.__panic('uv-read') // the next read callback panics: the victim's
    assert.equal(await exchange(port), '', 'the victim got no reply and its socket closed')
    ask()
    assert.match(await reply(), /^HTTP\/1\.1 200 /, 'the bystander connection is untouched')
    await thousandRequests(s.base)
  } finally {
    bystander.destroy()
    await s.close()
  }
})

test('AC-6: a panic in a close callback is contained and the server still drains', { skip }, async () => {
  const s = await start(uvApp())
  const port = Number(new URL(s.base).port)
  try {
    native.__panic('uv-close') // the next connection close callback panics
    assert.match(await exchange(port), /^HTTP\/1\.1 200 /)
    await thousandRequests(s.base)
  } finally {
    await s.close() // would hang if the panic had skipped the server's drain bookkeeping
  }
})

// agy RX-21 core gate #5: libuv callbacks run on the V8 thread; a caught panic there must not mark the
// next ordinary native error as ERR_RX_PANIC.
test('a contained uv panic leaves no panic mark for the next native error', { skip }, async () => {
  const s = await start(uvApp())
  const port = Number(new URL(s.base).port)
  try {
    native.__panic('uv-read')
    await exchange(port)
    // lib/panic.js codes the next native Error ERR_RX_PANIC whenever this mark is set.
    assert.equal(native.takePanic(), false)
  } finally {
    await s.close()
  }
})
