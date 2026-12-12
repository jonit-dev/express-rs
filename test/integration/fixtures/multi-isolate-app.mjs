// RX-28 fixture: one stateless app served by `workers` isolates. Env: WORKERS (default 4), LANE (uv | tokio | simulated cores).
// Env also: CRASH=1 (a worker throws 300 ms after it listens), EARLY_CLOSE=1 (close() right after listen()).
// The entry runs again in every worker thread, so the listen callback runs in each isolate; only the main one prints.
import { createRequire } from 'node:module'
import { setTimeout as sleep } from 'node:timers/promises'
import { isMainThread, threadId } from 'node:worker_threads'

const require = createRequire(import.meta.url)
const rs = require('../../../lib/express.js')
const native = require('../../../index.js')

const app = rs()
if (process.env.LANE) app[Symbol.for('express-rs.lane')] = Number(process.env.LANE) || process.env.LANE
app.get('/tid', (req, res) => res.json({ tid: threadId, runtimes: native.runtimeInitCount() }))
app.get('/die', (req, res) => {
  if (!isMainThread) {
    setTimeout(() => {
      if (req.query.exit) process.exit(3) // the thread stops itself
      throw new Error('die') // uncaught: kills this worker only
    }, 20)
  }
  res.json({ tid: threadId })
})
app.get('/slow', async (req, res) => {
  await sleep(300)
  res.json({ tid: threadId })
})
app.get('/hang', () => {}) // never replies: a request in flight when its worker dies
app.get('/hold', (req, res) => {
  res.writeHead(200)
  res.write('x') // an open stream: only closeAllConnections() ends it
})
const workers = Number(process.env.WORKERS ?? 4)
const server = app.listen(0, '127.0.0.1', { workers }, () => {
  if (isMainThread) console.log(`ready ${server.address().port}`)
  else if (process.env.CRASH)
    setTimeout(() => {
      throw new Error('boom') // uncaught: the main thread sees 'error' and then 'exit'
    }, 300)
})
if (process.env.EARLY_CLOSE) server.close()
server.on('error', (err) => console.log(`error ${err.message}`))
server.on('close', () => {
  if (isMainThread) console.log('closed')
})
process.on('SIGTERM', () => server.close())
process.on('SIGUSR2', () => server.closeAllConnections())
