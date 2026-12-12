const { isUint8Array } = require('node:util').types
const native = require('../index.js')

let pending

function queueReply(res, status, body, compress, etag) {
  if (!pending || typeof status !== 'number' || (typeof body !== 'string' && !isUint8Array(body))) {
    return res._handle.reply(status, res._serializeHeaders(etag !== 0), body, compress, etag)
  }
  // Share one prepared block per batch. Different policies fall back to their own complete text.
  const block = res._headerBlock && res._preparedHeaders()
  if (block) pending.block ??= block
  const shared = block !== undefined && block === pending.block
  const head = res._serializeHeaders(etag !== 0, shared)
  // Rust copies byte bodies during reply(); snapshot them before the handler can mutate them.
  if (typeof body !== 'string') body = Buffer.from(body)
  pending.frame.push(res._handle, status, (shared ? 8 : 0) | (etag << 1) | Number(compress), head, body)
  pending.responses.push(res)
  return true
}

function hasQueuedReply(handle) {
  return pending?.frame.includes(handle)
}

function runReplies(run, ...args) {
  const previous = pending
  const current = { frame: [], responses: [] }
  pending = current
  try {
    run(...args)
  } finally {
    pending = previous
    if (current.frame.length) {
      const failed = native.flushReplies(current.frame, current.block)
      if (failed) {
        for (let i = 0; i < current.responses.length; i++) {
          if (failed[i >> 3] & (1 << (i & 7))) current.responses[i]._sent = false
        }
      }
    }
  }
}

// The Tokio lane's JS entry runs one batch per event-loop turn. Rust wakes JS only while JS is idle
// (src/async_queue.rs); after a batch, JS pulls the next one in setImmediate. Timers, I/O and N-API
// finalizers run between batches, so a sustained load cannot starve the loop or pile up Request handles.
// Usage: `const queue = server.setFallback((batch) => drive(queue, run, batch))`.
function drive(queue, run, batch) {
  if (!batch.length) return
  try {
    runReplies(run, batch)
  } finally {
    setImmediate(next, queue, run)
  }
}

// An empty take makes JS idle again: Rust wakes it on the next request.
function next(queue, run) {
  drive(queue, run, queue.take())
}

module.exports = { drive, hasQueuedReply, queueReply, runReplies }
