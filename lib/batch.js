// The Tokio lane's JS entry runs one batch per event-loop turn. Rust wakes JS only while JS is idle
// (src/async_queue.rs); after a batch, JS pulls the next one in setImmediate. Timers, I/O and N-API
// finalizers run between batches, so a sustained load cannot starve the loop or pile up Request handles.
// Usage: `const queue = server.setFallback((batch) => drive(queue, run, batch))`.
function drive(queue, run, batch) {
  if (!batch.length) return
  try {
    run(batch)
  } finally {
    setImmediate(next, queue, run)
  }
}

// An empty take makes JS idle again: Rust wakes it on the next request.
function next(queue, run) {
  drive(queue, run, queue.take())
}

module.exports = { drive }
