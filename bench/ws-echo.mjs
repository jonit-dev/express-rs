// RX-18 echo benchmark: `ws` echo server on express@5.3.0 (Node http) vs express-rs (Tokio lane, libuv lane).
// Usage: flock <lock> node bench/ws-echo.mjs [express|tokio|uv ...]   Env: CONNS (50), DUR (4 s), SIZE (64 bytes), RUNS (1).
// Each client sends one message and waits for its echo (ping-pong), so the rate is messages per second per connection
// set. The server's CPU time per message comes from `process.cpuUsage()` over IPC, so the lanes compare on cost, not
// only on speed. Run `npm run build` first (a debug .node makes the express-rs rows meaningless).
import { fork } from 'node:child_process'
import { createRequire } from 'node:module'
import os from 'node:os'

const require = createRequire(import.meta.url)
const { WebSocket } = require('ws')
const CONNS = Number(process.env.CONNS ?? 50)
const DUR = Number(process.env.DUR ?? 4) * 1000
const SIZE = Number(process.env.SIZE ?? 64)
const RUNS = Number(process.env.RUNS ?? 1)

if (process.argv[2] === '--server') {
  const target = process.argv[3]
  const express = target === 'express' ? require('express') : require('../lib/express.js')
  const app = express()
  if (target !== 'express') app[Symbol.for('express-rs.lane')] = target
  const { WebSocketServer } = require('ws')
  const server = app.listen(0, '127.0.0.1', () => process.send({ port: server.address().port }))
  const wss = new WebSocketServer({ server })
  wss.on('connection', (ws) => ws.on('message', (data, isBinary) => ws.send(data, { binary: isBinary })))
  process.on('message', () => process.send({ cpu: process.cpuUsage() }))
} else {
  const targets = process.argv.slice(2).length ? process.argv.slice(2) : ['express', 'tokio', 'uv']
  console.log(
    `cpu: ${os.cpus()[0].model} x${os.cpus().length}; conns=${CONNS} size=${SIZE}B dur=${DUR / 1000}s runs=${RUNS}`,
  )
  for (const target of targets) {
    for (let run = 0; run < RUNS; run++) await measure(target)
  }
}

async function measure(target) {
  const child = fork(process.argv[1], ['--server', target])
  const port = await new Promise((resolve) => child.once('message', (m) => resolve(m.port)))
  const payload = Buffer.alloc(SIZE, 'x')
  let count = 0
  let stop = false
  const clients = Array.from({ length: CONNS }, () => new WebSocket(`ws://127.0.0.1:${port}/`))
  await Promise.all(clients.map((ws) => new Promise((resolve) => ws.once('open', resolve))))
  child.send('cpu')
  const before = await new Promise((resolve) => child.once('message', (m) => resolve(m.cpu)))
  for (const ws of clients) {
    ws.on('message', () => {
      count++
      if (!stop) ws.send(payload)
    })
    ws.send(payload)
  }
  const t0 = performance.now()
  await new Promise((resolve) => setTimeout(resolve, DUR))
  stop = true
  const secs = (performance.now() - t0) / 1000
  child.send('cpu')
  const after = await new Promise((resolve) => child.once('message', (m) => resolve(m.cpu)))
  const cpuUs = after.user - before.user + (after.system - before.system)
  console.log(
    `${target.padEnd(8)} ${Math.round(count / secs)
      .toString()
      .padStart(8)} msg/s   server CPU ${(cpuUs / count).toFixed(1)} us/msg`,
  )
  for (const ws of clients) ws.terminate()
  child.kill('SIGKILL')
  await new Promise((resolve) => child.once('exit', resolve))
}
