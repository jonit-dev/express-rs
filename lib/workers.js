// RX-28: opt-in multi-isolate mode, app.listen(port, { workers: N | 'auto' }).
// The main thread serves one isolate and runs N-1 worker_threads that re-run the entry script, so the app must be
// stateless across isolates. Each isolate binds the same port with SO_REUSEPORT (the kernel spreads the accepts);
// all of them share the process-wide Tokio pool in Rust. Windows has no SO_REUSEPORT: one isolate and a warning.
const os = require('node:os')
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads')

const kJob = '__expressRsWorker' // workerData key of the threads started here: { port, host }

// The job of this thread when a supervisor started it, else null.
function jobOf() {
  return (!isMainThread && workerData?.[kJob]) || null
}

// How many isolates one listen() starts: 1 (no pool) when `workers` is unset, 1, or unsupported here.
function isolateCount(workers, tls) {
  if (workers === undefined || workers === false || jobOf()) return 1
  const n = workers === 'auto' ? os.availableParallelism() : workers
  if (!Number.isInteger(n) || n < 1)
    throw new RangeError(`workers must be a positive integer or 'auto', got ${workers}`)
  if (n === 1) return 1
  if (tls) throw new TypeError('workers does not support TLS yet')
  if (!process.argv[1])
    throw new Error('workers re-runs the entry script: start the app from a file, not from -e or the REPL')
  if (process.platform === 'win32') {
    process.emitWarning('workers is not supported on Windows (no SO_REUSEPORT); serving from one isolate')
    return 1
  }
  return n
}

// Worker side: report when listening, follow the main thread's server (messages are the Server method names:
// close, closeIdleConnections, closeAllConnections), report when closed.
const FORWARDED = new Set(['close', 'closeIdleConnections', 'closeAllConnections'])
function joinPool(server) {
  const onMessage = (m) => FORWARDED.has(m) && server[m]()
  parentPort.on('message', onMessage)
  parentPort.postMessage('listening')
  server.once('close', () => {
    parentPort.off('message', onMessage) // drops the port's ref: nothing of ours keeps the thread alive
    parentPort.postMessage('closed')
  })
}

// Main side: starts count-1 more isolates on the bound port. A worker that fails or dies makes the server emit 'error'.
class Pool {
  constructor(server, count, job) {
    this.workers = new Set()
    this.failed = new Set() // workers that already reported an 'error': their 'exit' is the same failure
    this.waiting = count
    this.closing = false
    this.onReady = null
    try {
      for (let index = 1; index <= count; index++) this.spawn(server, { ...job, index })
    } catch (err) {
      this.closing = true // the caller reports this one error; the terminated workers stay silent
      for (const worker of this.workers) {
        worker.removeAllListeners()
        worker.terminate() // no half-started pool is left behind
      }
      this.workers.clear()
      throw err
    }
  }
  spawn(server, job) {
    const worker = new Worker(process.argv[1], { argv: process.argv.slice(2), workerData: { [kJob]: job } })
    this.workers.add(worker)
    worker.on('message', (m) => this.onMessage(worker, m))
    worker.on('error', (err) => {
      this.failed.add(worker)
      server.emit('error', err)
    })
    worker.on('exit', (code) => this.onExit(server, worker, code))
  }
  onMessage(worker, m) {
    if (m === 'listening' && --this.waiting === 0) this.onReady?.()
    if (m === 'closed') {
      worker.unref() // it ends by itself; a handle the app keeps open must not hold the process
      this.workers.delete(worker)
      if (this.workers.size === 0) this.onClosed?.()
    }
  }
  onExit(server, worker, code) {
    if (!this.workers.delete(worker)) return
    if (this.workers.size === 0) this.onClosed?.()
    if (!this.closing && !this.failed.has(worker)) {
      server.emit('error', new Error(`express-rs worker thread exited with code ${code}`))
    }
  }
  ready(cb) {
    if (this.waiting === 0) cb()
    else this.onReady = cb
  }
  // Sends a Server method name to every worker.
  send(method) {
    for (const worker of this.workers) worker.postMessage(method)
  }
  // Tells every worker to close its server; cb runs when all have drained.
  close(cb) {
    this.closing = true
    this.onClosed = cb
    if (this.workers.size === 0) return cb()
    this.send('close')
  }
}

module.exports = { jobOf, isolateCount, joinPool, Pool }
