// RX-22 AC-6 (D13): which lane a plain app.listen() picks. The rule is a core count (lib/lane.js); the tests force
// the count through the internal override on the app, and one test pins a real process with taskset.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import os from 'node:os'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { isExpress } from './_target.mjs'

const require = createRequire(import.meta.url)
const native = isExpress ? {} : require('../../index.js')
const { CROSSOVER } = isExpress ? {} : require('../../lib/lane.js')
const opts = { skip: isExpress || !native.UvServer }
const kLane = Symbol.for('express-rs.lane')

// The lane that served one request: the native class behind the server, and the Tokio lane's JS entry counter
// (only that lane batches through it).
async function laneOf(override, layer = null) {
  const rs = require('../../lib/express.js')
  const app = rs()
  app[Symbol.for('express-rs.noLower')] = true // the counter below needs the request to reach JS (RX-25 would lower it)
  if (override !== undefined) app[kLane] = override
  if (layer === 'static') app.use(rs.static(fileURLToPath(new URL('../native/fixtures/public', import.meta.url))))
  if (layer === 'compression') app.use(rs.compression())
  app.get('/', (req, res) => res.send('ok'))
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  try {
    const before = native.jsEntryCount()
    assert.equal(await (await fetch(`http://127.0.0.1:${server.address().port}/`)).text(), 'ok')
    return { lane: server._native.constructor.name, entries: native.jsEntryCount() - before }
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

test(
  'at or below the crossover core count a plain listen() serves on the libuv lane, above it on Tokio',
  opts,
  async () => {
    assert.deepEqual(await laneOf(CROSSOVER), { lane: 'UvServer', entries: 0 })
    assert.deepEqual(await laneOf(CROSSOVER + 1), { lane: 'RustServer', entries: 1 })
    assert.deepEqual(await laneOf(os.availableParallelism() + 64), { lane: 'RustServer', entries: 1 })
  },
)

test('an app with express.static or compression() stays on the Tokio lane at any core count', opts, async () => {
  for (const layer of ['static', 'compression']) {
    assert.equal((await laneOf(CROSSOVER, layer)).lane, 'RustServer', layer)
    assert.equal((await laneOf('uv', layer)).lane, 'UvServer', `${layer}: the internal override still wins`)
  }
})

test('with no override the machine decides: availableParallelism() against the crossover', opts, async () => {
  const want = os.availableParallelism() <= CROSSOVER ? 'UvServer' : 'RustServer'
  assert.equal((await laneOf(undefined)).lane, want)
})

test('the internal override can force either lane whatever the core count', opts, async () => {
  assert.equal((await laneOf('uv')).lane, 'UvServer')
  assert.equal((await laneOf('tokio')).lane, 'RustServer')
})

// availableParallelism() follows the CPU affinity mask, so a process pinned to one core takes the libuv lane.
test('a process pinned to one core (taskset) takes the lane the rule gives for 1 core', opts, (t) => {
  const code = `
    const app = require('./lib/express.js')()
    app.get('/', (req, res) => res.send('ok'))
    const s = app.listen(0, '127.0.0.1', () => {
      process.stdout.write(require('node:os').availableParallelism() + ' ' + s._native.constructor.name)
      s.close()
    })`
  const root = fileURLToPath(new URL('../..', import.meta.url))
  const r = spawnSync('taskset', ['-c', '0', process.execPath, '-e', code], { cwd: root, encoding: 'utf8' })
  if (r.error) return t.skip('taskset is not available')
  assert.equal(r.stdout.trim(), `1 ${1 <= CROSSOVER ? 'UvServer' : 'RustServer'}`, r.stderr)
})
