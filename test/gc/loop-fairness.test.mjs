// Under sustained keep-alive load the event loop must keep turning: timers fire, N-API finalizers run, live
// Request handles and RSS stay bounded. The load comes from a child process, because an in-process client
// needs the loop to turn and so stops the load itself when the loop starves.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { runqueueWaitMs } from '../integration/_lag.mjs'
import { express, isExpress, start } from '../integration/_target.mjs'

const CLIENTS = Number(process.env.CLIENTS ?? 4)
const { liveRequestCount } = createRequire(import.meta.url)('../../index.js')

const CLIENT = `
const http = require('node:http')
const [url, conns, ms] = [process.argv[1], Number(process.argv[2]), Number(process.argv[3])]
const agent = new http.Agent({ keepAlive: true, maxSockets: conns })
const end = Date.now() + ms
let done = 0
const one = () => {
  if (Date.now() > end) return
  http.get(url, { agent }, (res) => { res.resume(); res.on('end', () => { done++; one() }) }).on('error', one)
}
for (let i = 0; i < conns; i++) one()
setTimeout(() => { agent.destroy(); process.stdout.write(String(done)) }, ms + 200)
`

// A realistic handler costs tens of microseconds of JS: big batches then take milliseconds each.
function spin(us) {
  const end = performance.now() + us / 1000
  while (performance.now() < end);
}

function load(url, conns, ms) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', CLIENT, url, String(conns), String(ms)])
    let out = ''
    child.stdout.on('data', (c) => (out += c))
    child.on('error', reject)
    child.on('exit', () => resolve(Number(out)))
  })
}

test('keep-alive load from another process: timers advance, live requests and RSS stay bounded', async (t) => {
  const stats = {
    hits: 0,
    maxGap: 0,
    maxLive: 0,
    rss0: process.memoryUsage.rss(),
    maxRss: 0,
    last: 0,
    lastWait: 0,
    since: 0,
    maxBetween: 0,
  }
  const timer = setInterval(() => {
    const now = performance.now()
    const wait = runqueueWaitMs()
    // Only the part of a gap the thread did not spend waiting for a CPU counts: the host load stays out of it.
    if (stats.hits > 0) stats.maxGap = Math.max(stats.maxGap, now - stats.last - (wait - stats.lastWait))
    stats.maxBetween = Math.max(stats.maxBetween, stats.since)
    stats.since = 0
    stats.last = now
    stats.lastWait = wait
  }, 5)
  const app = express()
  app.get('/hit', (_req, res) => {
    if (++stats.hits % 500 === 0) {
      if (!isExpress) stats.maxLive = Math.max(stats.maxLive, liveRequestCount())
      stats.maxRss = Math.max(stats.maxRss, process.memoryUsage.rss())
    }
    stats.since++
    spin(20)
    res.send('ok')
  })
  const s = await start(app)
  try {
    // A busy host slows the clients: repeat the 2 s round (up to 5 times) until ONE round is big enough to judge.
    // The best single round must reach the rate (a sum over rounds would accept a fifth of it).
    let done = 0
    let bestRound = 0
    for (let round = 0; round < 5 && bestRound <= 1000; round++) {
      const before = stats.hits
      const runs = await Promise.all(Array.from({ length: CLIENTS }, () => load(`${s.base}/hit`, 50, 2000)))
      done += runs.reduce((a, b) => a + b, 0)
      bestRound = Math.max(bestRound, stats.hits - before)
    }
    const growthMiB = (stats.maxRss - stats.rss0) / 2 ** 20
    const info = `done=${done} hits=${stats.hits} maxGap=${stats.maxGap.toFixed(0)}ms maxBetween=${stats.maxBetween} maxLive=${stats.maxLive} rss+${growthMiB.toFixed(0)}MiB`
    t.diagnostic(info)
    assert.ok(bestRound > 1000, `load too small to judge (best round ${bestRound} hits): ${info}`)
    // Requests served between two timer ticks: host load cannot raise it, because one batch holds at most the
    // requests in flight (CLIENTS x 50). A fair loop served 308 at most; the starved loop served 1,557 or more.
    assert.ok(stats.maxBetween < 4 * 50 * CLIENTS, `requests served without a timer tick: ${info}`)
    // Coarse backup in time: the net gap is the on-CPU time plus the sleeps, so a loaded host shrinks the idle 1.2 s.
    assert.ok(stats.maxGap < 500, `event loop starved: ${info}`)
    // Finalizers trail GC by about one young generation of handles (~5k, also on the uv lane). A starved
    // loop never finalizes, so the count grows with the load (26k in 2 s before the fix).
    assert.ok(stats.maxLive < 12000, `live Request handles pile up: ${info}`)
    assert.ok(growthMiB < 100, `RSS grows under load: ${info}`)
  } finally {
    clearInterval(timer)
    await s.close()
  }
})
