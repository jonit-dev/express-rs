// Host-load probe. A worker thread sleeps 2 ms at a time (Atomics.wait) and writes how late each wake-up came into
// shared memory, with its own timestamps. A descheduled host makes the wake-ups late, like it delays the Rust and
// V8 threads. The worker never talks to the main thread, so a stall of the main thread cannot widen the reading.
// Tests widen a timing bound by the lateness seen in the same window: a busy host gets more room, a real latency
// bug on an idle host (lateness stays near 0.1 ms) still fails. A response needs about two wake-ups (the Rust side,
// then the JS thread), so tests allow 2x the lateness.
import { readFileSync } from 'node:fs'
import { Worker } from 'node:worker_threads'

export const now = () => performance.timeOrigin + performance.now()

const SLOTS = 8192 // 2 ms each: the last 16 s
const WORKER = `
const { workerData: { ring, count } } = require('node:worker_threads')
const [slots, n, gate] = [new Float64Array(ring), new Int32Array(count), new Int32Array(new SharedArrayBuffer(4))]
for (let i = 0; ; i++) {
  const t = performance.now()
  Atomics.wait(gate, 0, 0, 2)
  const end = performance.now()
  slots[(i % ${SLOTS}) * 2] = performance.timeOrigin + end
  slots[(i % ${SLOTS}) * 2 + 1] = Math.max(0, end - t - 2)
  Atomics.store(n, 0, i + 1)
}
`

export async function hostLag() {
  const [ring, count] = [new SharedArrayBuffer(SLOTS * 16), new SharedArrayBuffer(4)]
  const [slots, n] = [new Float64Array(ring), new Int32Array(count)]
  const worker = new Worker(WORKER, { eval: true, workerData: { ring, count } })
  worker.unref()
  while (Atomics.load(n, 0) < 5) await new Promise((r) => setTimeout(r, 5))
  return {
    // Worst wake-up lateness (ms) of the worker during [from, to] (epoch ms).
    gap(from, to) {
      let worst = 0
      for (let i = 0; i < SLOTS; i++) {
        const [end, late] = [slots[i * 2], slots[i * 2 + 1]]
        if (end >= from && end - late - 2 <= to) worst = Math.max(worst, late)
      }
      return worst
    },
    stop() {
      return worker.terminate()
    },
  }
}

// Time (ms) the calling thread has spent runnable but waiting for a CPU (Linux schedstat; 0 elsewhere).
// A timer gap minus the wait seen inside it is the time the loop itself kept the thread: that is what starves a loop.
export function runqueueWaitMs() {
  try {
    return Number(readFileSync('/proc/thread-self/schedstat', 'utf8').split(' ')[1]) / 1e6
  } catch {
    return 0
  }
}
