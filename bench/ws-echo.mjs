// RX-18 echo benchmark: `ws` echo server on express@5.3.0 (Node http) vs express-rs (Tokio lane, libuv lane).
// Usage: flock <lock> node bench/ws-echo.mjs [express|tokio|uv ...]   Env: CONNS (50), DUR (4 s), SIZE (64 bytes), RUNS (1).
// Each client sends one message and waits for its echo (ping-pong), so the rate is messages per second per connection
// set. The server's CPU time per message comes from `process.cpuUsage()` over IPC, so the lanes compare on cost, not
// only on speed. PERF=1 adds user-space instructions and cycles per message from `perf stat` (they hold still when
// the host is loaded, so two builds compare on a busy machine); MODE=raw takes `ws` out; it is split by thread (`node` = the V8 thread, the rest = Tokio and helpers). PROF=<dir> writes a V8
// CPU profile of the server (`node --cpu-prof`) there. Run `npm run build` first (a debug .node makes the express-rs rows meaningless).
import { fork, spawn } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import net from 'node:net'
import os from 'node:os'

const require = createRequire(import.meta.url)
const { WebSocket } = require('ws')
const CONNS = Number(process.env.CONNS ?? 50)
const DUR = Number(process.env.DUR ?? 4) * 1000
const SIZE = Number(process.env.SIZE ?? 64)
const RUNS = Number(process.env.RUNS ?? 1)
const RAW = process.env.MODE === 'raw' // MODE=raw: echo on the bare upgraded socket, with no `ws` on either side

if (process.argv[2] === '--server') {
  const target = process.argv[3]
  const express = target === 'express' ? require('express') : require('../lib/express.js')
  const app = express()
  if (target !== 'express') app[Symbol.for('express-rs.lane')] = target
  const { WebSocketServer } = require('ws')
  const server = app.listen(0, '127.0.0.1', () => process.send({ port: server.address().port }))
  if (RAW) {
    // The socket alone, with no WebSocket framing: what the `Duplex` itself costs per message.
    server.on('upgrade', (req, socket) => {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: raw\r\nConnection: Upgrade\r\n\r\n')
      socket.on('data', (chunk) => socket.write(chunk))
    })
  } else {
    const wss = new WebSocketServer({ server })
    wss.on('connection', (ws) => ws.on('message', (data, isBinary) => ws.send(data, { binary: isBinary })))
  }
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
  const clients = await Promise.all(Array.from({ length: CONNS }, () => (RAW ? rawClient(port) : wsClient(port))))
  child.send('cpu')
  const before = await new Promise((resolve) => child.once('message', (m) => resolve(m)))
  for (const ws of clients) {
    ws.on('message', () => {
      count++
      if (!stop) ws.send(payload)
    })
    ws.send(payload)
  }
  const perfFrom = count
  const perf = process.env.PERF ? perfStat(child.pid, DUR / 1000) : null
  const t0 = performance.now()
  await new Promise((resolve) => setTimeout(resolve, DUR))
  const perfMsgs = count - perfFrom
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
  if (perf) {
    const c = await perf
    const per = (n) => (n / perfMsgs).toFixed(0)
    console.log(
      `         user-space per message: ${per(c.instructions.main + c.instructions.other)} instructions (V8 thread ${per(c.instructions.main)}), ${per(c.cycles.main + c.cycles.other)} cycles (V8 thread ${per(c.cycles.main)})`,
    )
  }
  for (const ws of clients) ws.terminate()
  if (process.env.PROF)
    child.send('exit') // the profile is written at a clean exit
  else child.kill('SIGKILL')
  await new Promise((resolve) => child.once('exit', resolve))
}

async function wsClient(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`)
  await new Promise((resolve) => ws.once('open', resolve))
  return ws
}

// Same surface as a `ws` client for the loop above: `on('message')`, `send`, `terminate`.
async function rawClient(port) {
  const socket = net.connect(port, '127.0.0.1')
  socket.setNoDelay(true)
  socket.write('GET / HTTP/1.1\r\nHost: x\r\nUpgrade: raw\r\nConnection: Upgrade\r\n\r\n')
  let head = ''
  await new Promise((resolve) =>
    socket.on('data', function onHead(chunk) {
      head += chunk
      if (!head.includes('\r\n\r\n')) return
      socket.off('data', onHead)
      resolve()
    }),
  )
  return {
    on: (event, cb) => socket.on('data', () => cb()),
    send: (payload) => socket.write(payload),
    terminate: () => socket.destroy(),
  }
}

// `perf stat` on the server for `secs` seconds: counts of an event on the main (V8) thread and on all others.
function perfStat(pid, secs) {
  const args = [
    'stat',
    '--per-thread',
    '-e',
    'instructions:u,cycles:u',
    '-x,',
    '-p',
    String(pid),
    '--',
    'sleep',
    String(secs),
  ]
  const run = spawn('perf', args, { stdio: ['ignore', 'ignore', 'pipe'] })
  let out = ''
  run.stderr.on('data', (d) => {
    out += d
  })
  return new Promise((resolve) => run.on('close', () => resolve(sumCounts(out, pid))))
}

// Parses `name-tid,count,,event,...` lines.
function sumCounts(out, pid) {
  const sums = { instructions: { main: 0, other: 0 }, cycles: { main: 0, other: 0 } }
  for (const line of out.split('\n')) {
    const [who, count, , event] = line.split(',')
    const kind = event?.split(':')[0]
    if (sums[kind] && /^\d+$/.test(count)) sums[kind][who.endsWith(`-${pid}`) ? 'main' : 'other'] += Number(count)
  }
  return sums
}
