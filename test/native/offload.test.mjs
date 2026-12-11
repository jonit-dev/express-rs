// RX-23 AC-2: compressing a big response must not stall the thread that serves other requests.
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { express, isExpress, start } from '../integration/_target.mjs'

// 2 MiB of word-salad text: compressible, but not trivially, so brotli takes a few tens of milliseconds.
function bigText() {
  let seed = 12345
  const rand = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff)
  const words = Array.from({ length: 2000 }, () => rand().toString(36))
  const parts = []
  let size = 0
  while (size < 2 * 1024 * 1024) {
    const w = words[rand() % words.length]
    parts.push(w)
    size += w.length + 1
  }
  return Buffer.from(parts.join(' ').slice(0, 2 * 1024 * 1024)) // built once: the handler only hands it over
}

const text = bigText()

function makeApp() {
  const app = express()
  app.disable('etag') // hashing 2 MiB is about 2 ms of JS-thread work that no offload can remove; AC-2 measures compression
  app.use(express.compression())
  app.get('/hello', (req, res) => res.json({ ok: true }))
  app.get('/big', (req, res) => res.type('text/plain').send(text))
  return app
}

const client = fileURLToPath(new URL('./fixtures/offload-client.mjs', import.meta.url))
const helloP99 = async (base) => Number((await promisify(execFile)(process.execPath, [client, base, 'hello'])).stdout)
const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]

test('AC-2: hello keeps p99 under 2x idle while 2 MiB responses are brotli-compressed', {
  skip: isExpress || (process.env.CI && 'a latency ratio is not stable on shared CI runners; the local gate runs it'),
}, async (t) => {
  const s = await start(makeApp())
  let load
  try {
    await helloP99(s.base) // warm-up
    // Idle: the worst of three passes. Loaded: the median of three passes.
    const idle = Math.max(await helloP99(s.base), await helloP99(s.base), await helloP99(s.base))
    load = spawn(process.execPath, [client, s.base, 'load'], { stdio: ['ignore', 'pipe', 'inherit'] })
    let bigs = 0
    load.stdout.on('data', (d) => {
      bigs += String(d).split('\n').filter(Boolean).length
    })
    await new Promise((r) => setTimeout(r, 300)) // let the downloads ramp up
    const loaded = median([await helloP99(s.base), await helloP99(s.base), await helloP99(s.base)])
    t.diagnostic(`hello p99 ${loaded.toFixed(2)} ms under load, ${idle.toFixed(2)} ms idle, ${bigs} brotli /big`)
    // The load must really have run: still alive, and good brotli downloads completed during the window.
    assert.equal(load.exitCode, null, 'the /big load client exited (a bad reply)')
    assert.ok(bigs > 0, 'no brotli /big download completed during the measurement')
    // 1 ms of slack: an idle p99 under a millisecond is scheduler noise on a shared machine. Compression on the
    // thread that serves hello would add tens of milliseconds, so the check still fails for that.
    assert.ok(loaded < 2 * idle + 1, `hello p99 ${loaded.toFixed(2)} ms under load vs ${idle.toFixed(2)} ms idle`)
  } finally {
    load?.kill()
    await s.close()
  }
})
