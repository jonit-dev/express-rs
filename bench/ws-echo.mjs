// RX-18 echo benchmark: `ws` echo server on express@5.3.0 (Node http) vs express-rs (Tokio lane, libuv lane).
// Usage: flock <lock> node bench/ws-echo.mjs [express|tokio|uv ...]   Env: CONNS (50), DUR (4 s), SIZE (64 bytes), RUNS (1).
// Each client sends one message and waits for its echo (ping-pong), so the rate is messages per second per connection
// set. The server's CPU time per message comes from `process.cpuUsage()` over IPC, so the lanes compare on cost, not
// only on speed; it is split by thread (`node` = the V8 thread, the rest = Tokio and helpers). PROF=<dir> writes a V8
// CPU profile of the server (`node --cpu-prof`) there. Run `npm run build` first (a debug .node makes the express-rs rows meaningless).
import { fork } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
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
  process.on('message', (m) =>
    m === 'exit' ? process.exit(0) : process.send({ cpu: process.cpuUsage(), threads: threadTicks() }),
  )
} else {
  const targets = process.argv.slice(2).length ? process.argv.slice(2) : ['express', 'tokio', 'uv']
  console.log(
    `cpu: ${os.cpus()[0].model} x${os.cpus().length}; conns=${CONNS} size=${SIZE}B dur=${DUR / 1000}s runs=${RUNS}`,
  )
  for (const target of targets) {
    for (let run = 0; run < RUNS; run++) await measure(target)
  }
}

// Clock ticks (utime + stime) of the main (V8) thread and of all other threads, from /proc.
function threadTicks() {
  const out = {}
  for (const tid of readdirSync('/proc/self/task')) {
    const stat = readFileSync(`/proc/self/task/${tid}/stat`, 'utf8')
    const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    const key = tid === String(process.pid) ? 'node' : 'other'
    out[key] = (out[key] ?? 0) + Number(f[11]) + Number(f[12])
  }
  return out
}

async function measure(target) {
  const execArgv = process.env.PROF ? ['--cpu-prof', `--cpu-prof-dir=${process.env.PROF}`] : []
  const child = fork(process.argv[1], ['--server', target], { execArgv })
  const port = await new Promise((resolve) => child.once('message', (m) => resolve(m.port)))
  const payload = Buffer.alloc(SIZE, 'x')
  let count = 0
  let stop = false
  const clients = Array.from({ length: CONNS }, () => new WebSocket(`ws://127.0.0.1:${port}/`))
  await Promise.all(clients.map((ws) => new Promise((resolve) => ws.once('open', resolve))))
  child.send('cpu')
  const before = await new Promise((resolve) => child.once('message', (m) => resolve(m)))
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
  const after = await new Promise((resolve) => child.once('message', (m) => resolve(m)))
  const cpuUs = after.cpu.user - before.cpu.user + (after.cpu.system - before.cpu.system)
  const tick = 1e6 / 100 // CLK_TCK is 100 on Linux
  const thread = (k) => (((after.threads[k] ?? 0) - (before.threads[k] ?? 0)) * tick) / count
  console.log(
    `${target.padEnd(8)} ${Math.round(count / secs)
      .toString()
      .padStart(
        8,
      )} msg/s   server CPU ${(cpuUs / count).toFixed(1)} us/msg (V8 thread ${thread('node').toFixed(1)}, other threads ${thread('other').toFixed(1)})`,
  )
  for (const ws of clients) ws.terminate()
  if (process.env.PROF)
    child.send('exit') // the profile is written at a clean exit
  else child.kill('SIGKILL')
  await new Promise((resolve) => child.once('exit', resolve))
}
