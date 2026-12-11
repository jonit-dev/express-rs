// Host-load probe. Every 2 ms the main thread pings a worker thread and times the echo. A round trip costs two
// cross-thread wake-ups, like a response crossing the Rust and V8 threads, so under CPU contention it grows
// with the same scheduler delay. Tests widen a timing bound by the slowest round trip seen in the same window:
// a descheduled host gets more room, a real latency bug on an idle host (round trips stay near 0.2 ms) still fails.
import { readFileSync } from 'node:fs'
import { Worker } from 'node:worker_threads'

export const now = () => performance.timeOrigin + performance.now()

export async function hostLag() {
  const worker = new Worker(
    "require('node:worker_threads').parentPort.on('message', (m) => require('node:worker_threads').parentPort.postMessage(m))",
    {
      eval: true,
    },
  )
  const pings = []
  worker.on('message', (sent) => pings.push([sent, now()]))
  worker.unref() // after on('message'): a listener refs the worker again
  const timer = setInterval(() => worker.postMessage(now()), 2)
  timer.unref()
  while (pings.length < 5) await new Promise((r) => setTimeout(r, 5))
  return {
    // Slowest echo (ms) of a ping in flight during [from, to] (epoch ms).
    gap: (from, to) => pings.reduce((w, [a, b]) => (b >= from && a <= to ? Math.max(w, b - a) : w), 0),
    stop() {
      clearInterval(timer)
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
