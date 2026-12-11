// RX-06 GC probe app. argv: <shim|rust-only>. SIGUSR2 resets the counters after warmup;
// SIGINT prints {gcCount, gcMs, jsCalls, rssMiB, cpuUs} as one JSON line and exits.
import { createRequire } from 'node:module'
import { PerformanceObserver } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const rsDir = process.env.EXPRESS_RS_DIR ?? fileURLToPath(new URL('..', import.meta.url)) // a snapshot dir for A/B runs
const express = require(`${rsDir}/lib/express.js`)
const { jsDispatchCount } = require(`${rsDir}/index.js`)

let gcCount = 0
let gcMs = 0
new PerformanceObserver((list) => {
  for (const e of list.getEntries()) {
    gcCount++
    gcMs += e.duration
  }
}).observe({ entryTypes: ['gc'] })

const app = express()
if (process.argv[2] === 'rust-only') {
  app.use(express.cors())
  app.use(express.static(fileURLToPath(new URL('./public', import.meta.url))))
} else {
  // Fresh payload per request: the id and query come from the URL, the time from the clock.
  app.get('/users/:id', (req, res) => res.json({ id: req.params.id, q: req.query.x, at: Date.now(), tags: ['a', 'b'] }))
}

let calls0 = 0
let cpu0 = 0
const cpuUs = () => {
  const t = process.threadCpuUsage() // the V8 thread only: Tokio workers are not in it
  return t.user + t.system
}
process.on('SIGUSR2', () => {
  gcCount = 0
  gcMs = 0
  calls0 = jsDispatchCount()
  cpu0 = cpuUs()
})
process.on('SIGINT', () => {
  console.log(
    JSON.stringify({
      gcCount,
      gcMs,
      jsCalls: jsDispatchCount() - calls0,
      rssMiB: process.memoryUsage().rss / 1048576,
      cpuUs: cpuUs() - cpu0,
    }),
  )
  process.exit(0)
})
app.listen(Number(process.env.PORT), () => console.log('ready'))
