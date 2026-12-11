// RX-08 AC-6 / RX-24 AC-1: hold N idle SSE streams on one server process for HOLD seconds; record RSS, CPU & heartbeats.
// Usage: node bench/sse-hold.mjs [go|express-rs|express|fulmine ...]
// Env: N (10000), HOLD (60), HEARTBEAT_MS (15000), LANE (auto|uv|tokio), MODE (sse|ws), EXPRESS_RS_DIR, RESULT_JSON.
// MODE=ws holds N idle WebSocket connections (`ws` on the JS targets, gorilla/websocket on go; no fulmine).
// The server runs in a child process, so its numbers do not include the client sockets.
import { execFileSync, fork, spawn } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const N = Number(process.env.N ?? 10000)
const HOLD = Number(process.env.HOLD ?? 60)
const HEARTBEAT_MS = Number(process.env.HEARTBEAT_MS ?? 15000)
const MiB = 1024 * 1024
const LOCAL_ADDRS = ['127.0.0.2', '127.0.0.3', '127.0.0.4', '127.0.0.5']
const WS = process.env.MODE === 'ws'
// SSE: comment events. WS: unmasked server text frames (0x81, length, payload) with the same two payloads.
const OPEN_TOKEN = WS ? Buffer.from('\x81\x04open', 'latin1') : Buffer.from(': open\n\n')
const PING_TOKEN = WS ? Buffer.from('\x81\x04ping', 'latin1') : Buffer.from(': ping\n\n')
const CLIENT_REQUEST = WS
  ? 'GET /ws HTTP/1.1\r\nhost: x\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\nsec-websocket-version: 13\r\n\r\n'
  : 'GET /sse HTTP/1.1\r\nhost: x\r\n\r\n'
const TERM_CHUNK = Buffer.from('\r\n0\r\n\r\n')
const TERM_HEAD = Buffer.from('0\r\n\r\n')

if (process.argv[2] === '--serve') {
  serveJsTarget(process.argv[3])
} else {
  await main()
}

function serveJsTarget(target) {
  const rsDir = process.env.EXPRESS_RS_DIR ?? fileURLToPath(new URL('..', import.meta.url))
  const mod = { express: 'express', fulmine: 'fulmine.js', 'express-rs': `${rsDir}/lib/express.js` }[target]
  if (!mod) throw new Error(`Unknown JS target: ${target}`)
  if (WS && target === 'fulmine') throw new Error('fulmine has no WebSocket upgrade path')
  const express = require(mod)
  // The usual SSE shape: the app keeps each client and forgets it on close.
  const clients = new Set()
  const app = express()
  if (process.env.LANE && process.env.LANE !== 'auto') app[Symbol.for('express-rs.lane')] = process.env.LANE
  app.get('/sse', (req, res) => {
    res.setHeader('content-type', 'text/event-stream')
    res.setHeader('cache-control', 'no-cache')
    res.flushHeaders()
    res.write(': open\n\n')
    clients.add(res)
    res.on('close', () => clients.delete(res))
  })
  if (HEARTBEAT_MS > 0) {
    setInterval(() => {
      for (const res of clients) {
        if (res.writableEnded || res.destroyed || res.aborted || res.finished) clients.delete(res)
        else res.write(': ping\n\n')
      }
    }, HEARTBEAT_MS).unref()
  }
  const server = app.listen(0, '127.0.0.1', () => process.send({ port: server.address().port }))
  if (WS) serveWebSockets(server)
  process.on('message', (m) => {
    if (m !== 'mem') return
    globalThis.gc?.()
    const { rss, heapUsed } = process.memoryUsage()
    process.send({ rss, heapUsed })
  })
}

// The usual `ws` shape: one WebSocketServer on the HTTP server, one shared heartbeat timer over its clients.
function serveWebSockets(server) {
  const { WebSocketServer } = require('ws')
  const wss = new WebSocketServer({ server })
  wss.on('connection', (ws) => {
    ws.on('error', () => {})
    ws.send('open')
  })
  if (HEARTBEAT_MS > 0) {
    setInterval(() => {
      for (const ws of wss.clients) ws.send('ping')
    }, HEARTBEAT_MS).unref()
  }
}

async function main() {
  const targets = process.argv.slice(2).length ? process.argv.slice(2) : ['express-rs', 'express']
  const goBin = targets.includes('go') ? buildGoServer() : null
  const clkTck = readClkTck()
  try {
    printHeader(targets)
    const rows = []
    for (const target of targets) {
      const r = await runTarget(target, goBin, clkTck)
      rows.push(r)
      console.log(formatRow(r))
    }
    if (process.env.RESULT_JSON) fs.writeFileSync(process.env.RESULT_JSON, JSON.stringify(rows))
  } finally {
    if (goBin) fs.rmSync(goBin, { force: true })
  }
}

function buildGoServer() {
  const goDir = fileURLToPath(new URL('./go-sse', import.meta.url))
  const outBin = path.join(os.tmpdir(), `express-rs-go-sse-${process.pid}`)
  execFileSync('go', ['build', '-o', outBin, '.'], { cwd: goDir, stdio: 'inherit' })
  return outBin
}

function printHeader(targets) {
  const goVer = targets.includes('go')
    ? `, ${execFileSync('go', ['version'], { encoding: 'utf8' }).trim().split(/\s+/)[2]}`
    : ''
  const laneNote = process.env.LANE && targets.includes('express-rs') ? `, LANE=${process.env.LANE}` : ''
  console.log(
    `N=${N} idle ${WS ? 'WebSocket connections' : 'SSE streams'}, held ${HOLD} s, heartbeat ${HEARTBEAT_MS} ms, one server process (Node ${process.version}${goVer}${laneNote})\n`,
  )
  console.log(
    '| Target | streams after ramp | streams still open after hold | server RSS idle → held (MiB) | KiB/stream | server CPU (s) | heartbeats (min/avg/total) | hb p99 lag (ms) | JS heap (MiB) |',
  )
  console.log('|---|---|---|---|---|---|---|---|---|')
}

function readClkTck() {
  try {
    const v = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).trim())
    return Number.isFinite(v) && v > 0 ? v : 100
  } catch {
    return 100
  }
}

function readProcRssKb(pid) {
  const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8')
  const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status)
  if (!match) throw new Error(`VmRSS not found in /proc/${pid}/status`)
  return Number(match[1])
}

function readProcCpuTicks(pid) {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
  const rparen = stat.lastIndexOf(')')
  if (rparen === -1) throw new Error(`Unexpected /proc/${pid}/stat format`)
  const fields = stat
    .slice(rparen + 1)
    .trim()
    .split(/\s+/)
  return Number(fields[11]) + Number(fields[12])
}

async function startServer(target, goBin) {
  if (target === 'go') return startGoServer(goBin)
  return startJsServer(target)
}

function startJsServer(target) {
  const child = fork(new URL(import.meta.url).pathname, ['--serve', target], {
    execArgv: ['--expose-gc'],
    env: { ...process.env, HEARTBEAT_MS: String(HEARTBEAT_MS) },
  })
  const ask = () =>
    new Promise((resolve) => {
      child.once('message', resolve)
      child.send('mem')
    })
  return new Promise((resolve, reject) => {
    const onMessage = (msg) => {
      cleanup()
      resolve({ child, port: msg.port, ask })
    }
    const onError = (err) => {
      cleanup()
      reject(err)
    }
    const onExit = (code) => {
      cleanup()
      reject(new Error(`${target} server exited early (${code})`))
    }
    const cleanup = () => {
      child.off('message', onMessage)
      child.off('error', onError)
      child.off('exit', onExit)
    }
    child.on('message', onMessage)
    child.on('error', onError)
    child.on('exit', onExit)
  })
}

function startGoServer(goBin) {
  const child = spawn(goBin, [], {
    env: { ...process.env, PORT: '0', HEARTBEAT_MS: String(HEARTBEAT_MS) },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  return new Promise((resolve, reject) => {
    let buf = ''
    const onData = (chunk) => {
      buf += chunk.toString('utf8')
      const m = /^ready (\d+)\r?\n/m.exec(buf)
      if (!m) return
      cleanup()
      resolve({ child, port: Number(m[1]), ask: null })
    }
    const onError = (err) => {
      cleanup()
      reject(err)
    }
    const onExit = (code) => {
      cleanup()
      reject(new Error(`go server exited early (${code})`))
    }
    const cleanup = () => {
      child.stdout.off('data', onData)
      child.off('error', onError)
      child.off('exit', onExit)
    }
    child.stdout.on('data', onData)
    child.on('error', onError)
    child.on('exit', onExit)
  })
}

async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return
  await new Promise((resolve) => {
    const timer = setTimeout(() => child.kill('SIGKILL'), 2000)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
    child.kill('SIGTERM')
  })
}

async function runTarget(target, goBin, clkTck) {
  const { child, port, ask } = await startServer(target, goBin)
  const socks = new Array(N)
  const hbCounts = new Uint32Array(N)
  const lastPingMs = new Float64Array(N)
  const lags = []
  try {
    if (ask) await ask()
    const idleRssKb = readProcRssKb(child.pid)
    const open = await rampStreams(port, socks, hbCounts, lastPingMs, lags)
    const cpuBefore = readProcCpuTicks(child.pid)
    await sleep(HOLD * 1000)
    const cpuAfter = readProcCpuTicks(child.pid)
    const heldMem = ask ? await ask() : null
    const heldRssKb = readProcRssKb(child.pid)
    const alive = socks.filter((s) => s && !s.destroyed && !s.ended).length
    return buildResult({
      target,
      afterRamp: open,
      alive,
      idleRssKb,
      heldRssKb,
      cpuSec: Math.max(0, cpuAfter - cpuBefore) / clkTck,
      hbCounts,
      open,
      lags,
      heapMb: heldMem ? heldMem.heapUsed / MiB : null,
    })
  } finally {
    for (const s of socks) s?.destroy()
    await stopChild(child)
  }
}

async function rampStreams(port, socks, hbCounts, lastPingMs, lags) {
  let open = 0
  for (let base = 0; base < N; base += 500) {
    const batch = Math.min(500, N - base)
    await Promise.all(
      Array.from({ length: batch }, (_, offset) =>
        openStream(port, base + offset, socks, hbCounts, lastPingMs, lags).then(() => {
          open++
        }),
      ),
    )
  }
  return open
}

function buildResult({ target, afterRamp, alive, idleRssKb, heldRssKb, cpuSec, hbCounts, open, lags, heapMb }) {
  let hbTotal = 0
  let hbMin = open > 0 ? Infinity : 0
  for (let i = 0; i < open; i++) {
    const count = hbCounts[i]
    hbTotal += count
    if (count < hbMin) hbMin = count
  }
  return {
    target,
    afterRamp,
    alive,
    idleRssMb: idleRssKb / 1024,
    heldRssMb: heldRssKb / 1024,
    kibPerStream: N > 0 ? (heldRssKb - idleRssKb) / N : 0,
    cpuSec,
    hbMin,
    hbAvg: open > 0 ? hbTotal / open : 0,
    hbTotal,
    hbP99LagMs: lags.length > 0 ? percentile(lags, 0.99) : null,
    heapMb,
  }
}

function percentile(values, q) {
  if (values.length === 0) return 0
  const sorted = Float64Array.from(values).sort()
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1))
  return sorted[idx]
}

function formatRow(r) {
  const lag = r.hbP99LagMs === null ? '-' : r.hbP99LagMs.toFixed(1)
  const heap = r.heapMb === null ? '-' : r.heapMb.toFixed(0)
  const hb = `${r.hbMin} / ${r.hbAvg.toFixed(1)} / ${r.hbTotal}`
  return `| ${r.target} | ${r.afterRamp} | ${r.alive} | ${r.idleRssMb.toFixed(0)} → ${r.heldRssMb.toFixed(0)} | ${r.kibPerStream.toFixed(2)} | ${r.cpuSec.toFixed(2)} | ${hb} | ${lag} | ${heap} |`
}

function scanToken(chunk, start, matchCount, token, onMatch) {
  let matched = matchCount
  for (let i = start; i < chunk.length; i++) {
    const b = chunk[i]
    if (b === token[matched]) {
      matched++
      if (matched === token.length) {
        matched = 0
        if (onMatch(i + 1)) return matched
      }
    } else {
      matched = b === token[0] ? 1 : 0
    }
  }
  return matched
}

function recordPing(idx, hbCounts, lastPingMs, lags) {
  const now = performance.now()
  hbCounts[idx]++
  if (lastPingMs[idx] > 0) lags.push(Math.max(0, now - lastPingMs[idx] - HEARTBEAT_MS))
  lastPingMs[idx] = now
}

function isStreamTerminated(chunk) {
  return chunk.includes(TERM_CHUNK) || (chunk.length >= 5 && chunk.subarray(0, 5).equals(TERM_HEAD))
}

// Resolves once the stream's first event arrived. A later chunked terminator marks the stream
// ended even if the keep-alive socket stays open.
function openStream(port, idx, socks, hbCounts, lastPingMs, lags) {
  return new Promise((resolve, reject) => {
    const opts = { port, host: '127.0.0.1' }
    if (N > 20000) opts.localAddress = LOCAL_ADDRS[idx % LOCAL_ADDRS.length]
    const s = net.connect(opts, () => s.write(CLIENT_REQUEST))
    socks[idx] = s
    let settled = false
    let openMatch = 0
    let pingMatch = 0
    const fail = (err) => {
      s.ended = true
      if (settled) return
      settled = true
      reject(err)
    }
    s.on('data', (chunk) => {
      let pos = 0
      if (!settled) {
        openMatch = scanToken(chunk, 0, openMatch, OPEN_TOKEN, (nextPos) => {
          pos = nextPos
          settled = true
          resolve()
          return true
        })
        if (!settled) return
      }
      pingMatch = scanToken(chunk, pos, pingMatch, PING_TOKEN, () => {
        recordPing(idx, hbCounts, lastPingMs, lags)
        return false
      })
      if (isStreamTerminated(chunk)) s.ended = true
    })
    s.on('close', () => fail(new Error(`stream ${idx} closed before open`)))
    s.on('error', fail)
  })
}
