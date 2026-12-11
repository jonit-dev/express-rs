// RX-33 echo benchmark: native `app.ws` routes against Express + express-ws and fulmine.js `app.ws`.
// Usage: flock <lock> node bench/ws-native-echo.mjs [express-ws|tokio|uv|fulmine ...]
// Env: CONNS (50), DUR (4 s), SIZE (64 bytes), RUNS (1), CLIENTS (4 load processes), KIND (binary|text), PROF=<dir>.
// Every target echoes each message it receives: the handler parses nothing and keeps nothing, so the rate is the cost
// of the WebSocket path itself. The load comes from CLIENTS separate processes with raw sockets (a single `ws` client
// process saturates near 120k msg/s and would cap every target), each connection sending one message and waiting for
// its echo. Server CPU per message comes from `process.cpuUsage()` over IPC, split by thread (`V8` = the main thread,
// `other` = Tokio and helpers). Run `npm run build` first (a debug .node makes the express-rs rows meaningless).
import { fork } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import net from 'node:net'
import os from 'node:os'

const require = createRequire(import.meta.url)
const CONNS = Number(process.env.CONNS ?? 50)
const DUR = Number(process.env.DUR ?? 4) * 1000
const SIZE = Number(process.env.SIZE ?? 64)
const RUNS = Number(process.env.RUNS ?? 1)
const CLIENTS = Math.min(Number(process.env.CLIENTS ?? 4), CONNS)
const OPCODE = process.env.KIND === 'text' ? 1 : 2

function serve(target) {
  const echo = (ws) => ws.on('message', (data) => ws.send(data)) // express-ws and express-rs: a string stays text, a Buffer binary
  let listen
  if (target === 'fulmine') {
    const app = require('fulmine.js')()
    app.ws('/', { message: (ws, data, isBinary) => ws.send(data, isBinary) })
    listen = app.listen(0, () => ready(listen.address().port))
  } else {
    const express = target === 'express-ws' ? require('express') : require('../lib/express.js')
    const app = express()
    if (target === 'express-ws') require('express-ws')(app)
    else app[Symbol.for('express-rs.lane')] = target
    app.ws('/', echo)
    listen = app.listen(0, '127.0.0.1', () => ready(listen.address().port))
  }
  process.on('message', (m) =>
    m === 'exit'
      ? process.exit(0)
      : process.send({ cpu: process.cpuUsage(), threads: threadTicks(), rss: process.memoryUsage.rss() }),
  )
}

const ready = (port) => process.send({ port })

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

// One raw connection in ping-pong: handshake, then one masked frame out per echo of `echoLen` bytes in.
function pingPong(port, handshake, frame, echoLen, state) {
  const s = net.connect({ port, host: '127.0.0.1' })
  s.setNoDelay(true)
  let upgraded = false
  let acc = 0
  s.on('data', (chunk) => {
    let n = chunk.length
    if (!upgraded) {
      const at = chunk.indexOf('\r\n\r\n')
      if (at < 0) return
      upgraded = true
      n -= at + 4
      state.opened()
    }
    acc += n
    while (acc >= echoLen) {
      acc -= echoLen
      state.count++
      if (state.running) s.write(frame)
    }
  })
  s.on('error', () => {})
  s.write(handshake)
  return s
}

// A load process: `conns` raw sockets. A masked client frame goes out, an unmasked echo of the same length comes back.
function load(port, conns, size, opcode) {
  const key = randomBytes(4)
  const body = Buffer.alloc(size, 'x').map((b, i) => b ^ key[i & 3])
  const lenField = size < 126 ? [0x80 | size] : [0x80 | 126, size >> 8, size & 255]
  const frame = Buffer.concat([Buffer.from([0x80 | opcode, ...lenField]), key, body])
  const echoLen = 2 + (size < 126 ? 0 : 2) + size
  const handshake = `GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`
  let open = 0
  const state = { count: 0, running: false, opened: () => ++open === conns && process.send('ready') }
  const socks = Array.from({ length: conns }, () => pingPong(port, handshake, frame, echoLen, state))
  process.on('message', (m) => {
    state.running = m === 'start'
    if (m === 'start') for (const s of socks) s.write(frame)
    if (m !== 'stop') return
    process.send({ count: state.count })
    for (const s of socks) s.destroy()
    setTimeout(() => process.exit(0), 50)
  })
}

const once = (child) => new Promise((resolve) => child.once('message', resolve))

async function main(targets) {
  console.log(
    `cpu: ${os.cpus()[0].model} x${os.cpus().length}; conns=${CONNS} size=${SIZE}B kind=${OPCODE === 1 ? 'text' : 'binary'} dur=${DUR / 1000}s runs=${RUNS} clients=${CLIENTS}`,
  )
  for (const target of targets) {
    for (let run = 0; run < RUNS; run++) await measure(target)
  }
}

async function measure(target) {
  const execArgv = process.env.PROF ? ['--cpu-prof', `--cpu-prof-dir=${process.env.PROF}`] : []
  const server = fork(process.argv[1], ['--server', target], { execArgv })
  const { port } = await once(server)
  const per = Array.from({ length: CLIENTS }, (_, i) => Math.floor(CONNS / CLIENTS) + (i < CONNS % CLIENTS ? 1 : 0))
  const workers = per.map((n) => fork(process.argv[1], ['--client', port, n, SIZE, OPCODE]))
  await Promise.all(workers.map(once))
  server.send('cpu')
  const before = await once(server)
  for (const w of workers) w.send('start')
  const t0 = performance.now()
  await new Promise((resolve) => setTimeout(resolve, DUR))
  server.send('cpu')
  const after = await once(server)
  const secs = (performance.now() - t0) / 1000
  const counts = workers.map(once)
  for (const w of workers) w.send('stop')
  const count = (await Promise.all(counts)).reduce((a, m) => a + m.count, 0)
  const cpuUs = after.cpu.user - before.cpu.user + (after.cpu.system - before.cpu.system)
  const tick = 1e6 / 100 // CLK_TCK is 100 on Linux
  const thread = (k) => (((after.threads[k] ?? 0) - (before.threads[k] ?? 0)) * tick) / count
  console.log(
    `${target.padEnd(10)} ${String(Math.round(count / secs)).padStart(8)} msg/s   server CPU ${(cpuUs / count).toFixed(1)} us/msg (V8 thread ${thread('node').toFixed(1)}, other ${thread('other').toFixed(1)})   RSS ${(after.rss / 2 ** 20).toFixed(0)} MiB`,
  )
  if (process.env.PROF)
    server.send('exit') // the profile is written at a clean exit
  else server.kill('SIGKILL')
  await new Promise((resolve) => server.once('exit', resolve))
}

const mode = process.argv[2]
if (mode === '--server') serve(process.argv[3])
else if (mode === '--client') load(...process.argv.slice(3).map(Number))
else main(process.argv.slice(2).length ? process.argv.slice(2) : ['express-ws', 'tokio', 'uv', 'fulmine'])
