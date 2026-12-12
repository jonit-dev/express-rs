// audit napi-unsafe-2: when the process runs out of file descriptors (EMFILE / ENFILE), the accept loop must back off
// instead of spinning on the failing accept(), and must serve new connections again once descriptors free up.
// Node (libuv) never spins here: it accepts and drops the surplus connection. Runs under a low `ulimit -n` in a child.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const fixture = fileURLToPath(new URL('./fixtures/emfile-app.mjs', import.meta.url))
const opts = { skip: process.platform !== 'linux' && 'needs /proc and ulimit' }
const TICKS_PER_SECOND = 100 // sysconf(_SC_CLK_TCK) is 100 on every Linux this runs on

// utime + stime of the whole process (every thread), in seconds.
function cpuSeconds(pid) {
  const rest = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ')
  return (Number(rest[11]) + Number(rest[12])) / TICKS_PER_SECOND
}

function boot() {
  const child = spawn('sh', ['-c', 'ulimit -n 128 && exec "$0" "$1"', process.execPath, fixture], {
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const ready = new Promise((resolve, reject) => {
    let out = ''
    child.stdout.on('data', (c) => {
      out += c
      const m = /ready (\d+)/.exec(out)
      if (m) resolve(Number(m[1]))
    })
    child.on('exit', () => reject(new Error('fixture exited early')))
  })
  return { child, ready }
}

function get(port) {
  return new Promise((resolve, reject) => {
    http
      .get({ port, host: '127.0.0.1', path: '/', agent: false, timeout: 2000 }, (res) => {
        res.resume()
        res.on('end', () => resolve(res.statusCode))
      })
      .on('timeout', function () {
        this.destroy(new Error('timeout'))
      })
      .on('error', reject)
  })
}

async function getWithin(port, ms) {
  const end = Date.now() + ms
  for (;;) {
    try {
      return await get(port)
    } catch (err) {
      if (Date.now() > end) throw err
      await sleep(100)
    }
  }
}

test('out of descriptors: no accept spin, and new connections are served once descriptors free up', opts, async (t) => {
  const { child, ready } = boot()
  t.after(() => child.kill())
  const port = await ready
  assert.equal(await get(port), 200)
  // 400 idle sockets against a limit of 128 descriptors: the server runs out and the rest wait in the backlog.
  // Once the listen backlog fills, surplus handshakes may wait for a descriptor
  // we only free in finally. Require enough connections to exhaust the child.
  let connected = 0
  const idle = Array.from({ length: 400 }, () => {
    const socket = net.connect(port, '127.0.0.1', () => connected++)
    return socket.on('error', () => {})
  })
  try {
    for (let i = 0; i < 50 && connected < 128; i++) await sleep(100)
    assert.ok(connected >= 128, 'too few connections to exhaust the descriptor limit')
    await sleep(500)
    const before = cpuSeconds(child.pid)
    await sleep(2000)
    const used = cpuSeconds(child.pid) - before
    assert.ok(
      used < 0.3,
      `server used ${used.toFixed(2)} s of CPU in 2 s of idle descriptor exhaustion (a spin uses ~2 s)`,
    )
  } finally {
    for (const s of idle) s.destroy()
  }
  assert.equal(await getWithin(port, 8000), 200, 'the server accepts again after the descriptors free up')
})
