// RX-28 fixture: one stateless app served by `workers` isolates. Env: WORKERS (default 4), LANE (uv | tokio).
// The entry runs again in every worker thread, so the listen callback runs in each isolate; only the main one prints.
import { createRequire } from 'node:module'
import { setTimeout as sleep } from 'node:timers/promises'
import { isMainThread, threadId } from 'node:worker_threads'

const require = createRequire(import.meta.url)
const rs = require('../../../lib/express.js')
const native = require('../../../index.js')

const app = rs()
if (process.env.LANE) app[Symbol.for('express-rs.lane')] = process.env.LANE
app.get('/tid', (req, res) => res.json({ tid: threadId, runtimes: native.runtimeInitCount() }))
app.get('/slow', async (req, res) => {
  await sleep(300)
  res.json({ tid: threadId })
})
const workers = Number(process.env.WORKERS ?? 4)
const server = app.listen(0, '127.0.0.1', { workers }, () => {
  if (isMainThread) console.log(`ready ${server.address().port}`)
})
server.on('close', () => {
  if (isMainThread) console.log('closed')
})
process.on('SIGTERM', () => server.close())
