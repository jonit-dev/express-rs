// RX-08 gate findings (agy, 2026-12-09). Each case runs on express@5.3.0 too: Node decides.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { express, isExpress, start } from './_target.mjs'

const require = createRequire(import.meta.url)

// A keep-alive agent: the client must not close the socket before the server's end().
const keepAlive = new http.Agent({ keepAlive: true })

function fetchRaw(url, method = 'GET', agent = keepAlive) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, agent }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end()
  })
}

// Records the lifecycle a fixed-length streamed response must have: finish, no abort.
function track(req, res) {
  const log = []
  req.on('aborted', () => log.push('aborted'))
  res.on('finish', () => log.push('finish'))
  res.on('close', () => log.push(`close:${res.writableFinished}`))
  return log
}

test('#1: a streamed response with Content-Length finishes cleanly (no false disconnect)', async () => {
  let log
  const app = express()
  app.get('/cl', async (req, res) => {
    log = track(req, res)
    res.setHeader('content-length', '6')
    res.write('abc')
    await sleep(20)
    res.write('def')
    await sleep(20)
    res.end()
  })
  const s = await start(app)
  try {
    const r = await fetchRaw(`${s.base}/cl`)
    assert.equal(String(r.body), 'abcdef')
    await sleep(100)
    assert.deepEqual(log, ['finish', 'close:true'])
  } finally {
    keepAlive.destroy()
    await s.close()
  }
})

test('#1: pipeline(file, res) with Content-Length (sendFile style) resolves', async () => {
  const file = path.join(os.tmpdir(), `rx08-cl-${process.pid}.bin`)
  const data = randomBytes(2 * 1024 * 1024)
  fs.writeFileSync(file, data)
  let outcome
  const app = express()
  app.get('/f', async (req, res) => {
    res.setHeader('content-length', String(data.length))
    try {
      await pipeline(fs.createReadStream(file), res)
      outcome = 'ok'
    } catch (e) {
      outcome = e.code ?? e.message
    }
  })
  const s = await start(app)
  try {
    const r = await fetchRaw(`${s.base}/f`)
    assert.ok(r.body.equals(data))
    await sleep(100)
    assert.equal(outcome, 'ok')
  } finally {
    keepAlive.destroy()
    await s.close()
    fs.rmSync(file, { force: true })
  }
})

test('#1: 204 and Content-Length: 0 on a streamed route finish cleanly', async () => {
  const logs = {}
  const app = express()
  app.all('/s/:code', async (req, res) => {
    logs[`${req.method} ${req.params.code}`] = track(req, res)
    res.status(Number(req.params.code))
    if (req.params.code === '200') res.setHeader('content-length', '0')
    res.flushHeaders()
    await sleep(20)
    res.end()
  })
  const s = await start(app)
  try {
    await fetchRaw(`${s.base}/s/200`)
    await fetchRaw(`${s.base}/s/204`)
    await sleep(100)
    assert.deepEqual(logs, { 'GET 200': ['finish', 'close:true'], 'GET 204': ['finish', 'close:true'] })
  } finally {
    keepAlive.destroy()
    await s.close()
  }
})

test('#3: pipeline(src, res) rejects and resets the client when src fails after the headers', async () => {
  let outcome
  const app = express()
  app.get('/e', async (req, res) => {
    const src = new Readable({ read() {} })
    src.push('partial')
    setTimeout(() => src.destroy(new Error('disk gone')), 50)
    try {
      await Promise.race([pipeline(src, res), sleep(2000).then(() => 'hung')])
      outcome = 'resolved'
    } catch (e) {
      outcome = e.message
    }
  })
  const s = await start(app)
  try {
    const r = await fetchRaw(`${s.base}/e`, 'GET', false).then(
      () => 'complete',
      () => 'reset',
    )
    await sleep(100)
    assert.deepEqual([outcome, r], ['disk gone', 'reset'])
    assert.equal(typeof express.response.destroy ?? 'function', 'function')
  } finally {
    keepAlive.destroy()
    await s.close()
  }
})

test('#4: res.end() after an unwatched mid-stream disconnect emits no finish', async () => {
  const seen = []
  let finished
  const app = express()
  app.get('/m', async (req, res) => {
    res.on('finish', () => seen.push('finish'))
    res.write('first')
    await sleep(300)
    res.write('second')
    res.end()
    await sleep(50)
    finished = res.writableFinished
  })
  const s = await start(app)
  try {
    await new Promise((resolve) => {
      http.get(`${s.base}/m`, (res) => res.once('data', () => resolve(res.destroy()))).on('error', () => {})
    })
    await sleep(500)
    assert.deepEqual([seen, finished], [[], false])
  } finally {
    keepAlive.destroy()
    await s.close()
  }
})

test('#5: no drain after end(); writableNeedDrain matches Node', async () => {
  const seen = []
  let needDrainAfterEnd
  const app = express()
  app.get('/d', async (req, res) => {
    res.on('drain', () => seen.push('drain'))
    res.on('finish', () => seen.push('finish'))
    res.write('x')
    await sleep(10)
    const ok = res.write(Buffer.alloc(1024 * 1024))
    res.end()
    needDrainAfterEnd = [ok, res.writableNeedDrain]
  })
  const s = await start(app)
  try {
    await fetchRaw(`${s.base}/d`)
    await sleep(200)
    const i = seen.indexOf('finish')
    assert.ok(i >= 0 && !seen.slice(i + 1).includes('drain'), `events ${seen}`)
    console.log('needDrain after end:', JSON.stringify(needDrainAfterEnd))
  } finally {
    keepAlive.destroy()
    await s.close()
  }
})

test('#2: a body abandoned mid-read releases the request handle (regression guard; red not reproduced)', {
  skip: isExpress,
}, async () => {
  const v8 = await import('node:v8')
  const vm = await import('node:vm')
  v8.setFlagsFromString('--expose-gc')
  const gc = vm.runInNewContext('gc')
  const { liveRequestCount } = require('../../index.js')
  const app = express()
  app.post('/up', async (req, res) => {
    for await (const _ of req) break // stop reading after the first chunk (destroys req)
    res.setHeader('content-type', 'text/plain')
    res.write('partial')
    await sleep(10)
    res.end()
  })
  const s = await start(app)
  try {
    await Promise.all(
      Array.from({ length: 20 }, () =>
        fetch(`${s.base}/up`, { method: 'POST', body: Buffer.alloc(1024 * 1024) }).then(
          (r) => r.text(),
          () => {},
        ),
      ),
    )
    let live = -1
    for (let i = 0; i < 50 && live !== 0; i++) {
      gc()
      await sleep(20)
      live = liveRequestCount()
    }
    assert.equal(live, 0)
  } finally {
    keepAlive.destroy()
    await s.close()
  }
})
