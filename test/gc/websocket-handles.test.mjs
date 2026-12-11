// RX-18: upgraded sockets must not leak Request handles, TSFNs or sockets: 300 open/close cycles end with none alive.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import v8 from 'node:v8'
import vm from 'node:vm'
import { express, isExpress } from '../integration/_target.mjs'

const require = createRequire(import.meta.url)
const { WebSocket, WebSocketServer } = require('ws')

test('300 WebSocket connections that open, echo and close leave no live request handle behind', async () => {
  const server = await new Promise((resolve) => {
    const s = express().listen(0, '127.0.0.1', () => resolve(s))
  })
  const wss = new WebSocketServer({ server })
  wss.on('connection', (ws) => ws.on('message', (m) => ws.send(m)))
  const { port } = server.address()
  try {
    await cycle(port, wss)
  } finally {
    wss.close()
    await new Promise((resolve) => server.close(resolve))
  }
})

async function cycle(port, wss) {
  v8.setFlagsFromString('--expose-gc')
  const gc = vm.runInNewContext('gc')
  for (let i = 0; i < 300; i += 10) {
    await Promise.all(
      Array.from({ length: 10 }, async () => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/`)
        await new Promise((resolve) => ws.once('open', resolve))
        ws.send('x')
        await new Promise((resolve) => ws.once('message', resolve))
        ws.close()
        await new Promise((resolve) => ws.once('close', resolve))
      }),
    )
  }
  // The client's close event can come before the server socket's own: wait for the server to see them all go.
  for (let i = 0; i < 100 && wss.clients.size > 0; i++) await sleep(20)
  assert.equal(wss.clients.size, 0)
  if (!isExpress) {
    const { liveRequestCount } = require('../../index.js')
    let live = -1
    for (let i = 0; i < 50 && live !== 0; i++) {
      gc()
      await sleep(20)
      live = liveRequestCount()
    }
    assert.equal(live, 0, `${live} request handles still alive`)
  }
}
