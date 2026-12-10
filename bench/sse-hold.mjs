// RX-08 AC-6: hold N idle SSE streams on one server process for HOLD seconds; record memory.
// Usage: node bench/sse-hold.mjs [express-rs|express|fulmine ...]   Env: N (10000), HOLD (60),
// EXPRESS_RS_DIR (express-rs snapshot, default this repo), RESULT_JSON (also write the rows there).
// The server runs in a child process, so its numbers do not include the 10k client sockets.
import { fork } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import net from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const N = Number(process.env.N ?? 10000)
const HOLD = Number(process.env.HOLD ?? 60)
const MiB = 1024 * 1024

if (process.argv[2] === '--serve') {
  const rsDir = process.env.EXPRESS_RS_DIR ?? fileURLToPath(new URL('..', import.meta.url))
  const express = require(
    { express: 'express', fulmine: 'fulmine.js', 'express-rs': `${rsDir}/lib/express.js` }[process.argv[3]],
  )
  // The usual SSE shape: the app keeps each client and forgets it on close.
  const clients = new Set()
  const app = express()
  if (process.env.LANE && process.env.LANE !== 'auto') app[Symbol.for('express-rs.lane')] = process.env.LANE
  app.get('/sse', (req, res) => {
    res.setHeader('content-type', 'text/event-stream')
    res.flushHeaders()
    res.write(': open\n\n')
    clients.add(res)
    res.on('close', () => clients.delete(res))
  })
  const server = app.listen(0, '127.0.0.1', () => process.send({ port: server.address().port }))
  process.on('message', (m) => {
    if (m !== 'mem') return
    globalThis.gc?.()
    const { rss, heapUsed } = process.memoryUsage()
    process.send({ rss, heapUsed })
  })
} else {
  const targets = process.argv.slice(2).length ? process.argv.slice(2) : ['express-rs', 'express']
  console.log(`N=${N} idle SSE streams, held ${HOLD} s, one server process (Node ${process.version})\n`)
  console.log(
    '| Target | streams after ramp | streams still open after hold | server RSS idle → held (MiB) | JS heap used held (MiB) |',
  )
  console.log('|---|---|---|---|---|')
  const rows = []
  for (const t of targets) {
    rows.push(await run(t))
    console.log(row(rows.at(-1)))
  }
  if (process.env.RESULT_JSON) fs.writeFileSync(process.env.RESULT_JSON, JSON.stringify(rows))
}

async function run(target) {
  const child = fork(new URL(import.meta.url).pathname, ['--serve', target], { execArgv: ['--expose-gc'] })
  const ask = () =>
    new Promise((resolve) => {
      child.once('message', resolve)
      child.send('mem')
    })
  const { port } = await new Promise((resolve) => child.once('message', resolve))
  const idle = await ask()
  const socks = []
  let open = 0
  for (let i = 0; i < N; i += 500) {
    await Promise.all(Array.from({ length: Math.min(500, N - i) }, () => openStream(port, socks).then(() => open++)))
  }
  const afterRamp = open
  await sleep(HOLD * 1000)
  const held = await ask()
  const alive = socks.filter((s) => !s.destroyed && !s.ended).length
  for (const s of socks) s.destroy()
  child.kill()
  return { target, afterRamp, alive, idleRssMb: idle.rss / MiB, heldRssMb: held.rss / MiB, heapMb: held.heapUsed / MiB }
}

function row(r) {
  return `| ${r.target} | ${r.afterRamp} | ${r.alive} | ${r.idleRssMb.toFixed(0)} → ${r.heldRssMb.toFixed(0)} | ${r.heapMb.toFixed(0)} |`
}

// Resolves once the stream's first event arrived. A later chunked terminator marks the stream
// ended even if the keep-alive socket stays open.
function openStream(port, socks) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => s.write('GET /sse HTTP/1.1\r\nhost: x\r\n\r\n'))
    socks.push(s)
    s.once('data', resolve)
    s.on('data', (c) => {
      if (c.includes('\r\n0\r\n\r\n') || c.subarray(0, 5).toString() === '0\r\n\r\n') s.ended = true
    })
    s.on('error', reject)
  })
}
