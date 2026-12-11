// RX-22 (D13): which lane serves a plain HTTP/1.1 listener. The libuv lane runs hyper on Node's own thread: it wins
// while the process has few cores (no thread hop between hyper and V8) and loses once the Tokio workers can run
// beside the V8 thread. The crossover is measured, see PRD-RX-22. TLS and HTTP/2 would always take the Tokio lane.
const os = require('node:os')
const { UvServer } = require('../index.js')

// The largest core count at which the libuv lane is chosen. `availableParallelism()` honors taskset and cgroup limits.
const CROSSOVER = 1

// Internal test override on an app, never a user option: 'uv', 'tokio', or a core count to apply the rule to.
const kLane = Symbol.for('express-rs.lane')

// `offloads`: the app has native static or compression layers, whose work the libuv lane hands to the Tokio pool (a loss).
// `tls`: TLS and HTTP/2 always run on the Tokio lane. `isolates`: how many V8 isolates split this process's cores.
function pickLane(app, offloads, tls = false, isolates = 1) {
  if (tls || !UvServer) return 'tokio' // TLS/HTTP2 and Windows builds always take the Tokio lane
  const override = app[kLane]
  if (override === 'uv' || override === 'tokio') return override
  // `isolates` (RX-28 workers) share the cores: each isolate counts its own slice.
  const cores = typeof override === 'number' ? override : Math.floor(os.availableParallelism() / isolates)
  return cores <= CROSSOVER && !offloads ? 'uv' : 'tokio'
}

module.exports = { pickLane, CROSSOVER }
