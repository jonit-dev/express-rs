// RX-08 Phase 2. Sizes are scaled from the PRD (1 GiB at 1 MiB/s would run 17 min): a client that
// stalls for 2 s while 256 MiB is on offer shows the same thing, bounded or unbounded memory.
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { express, start } from './_target.mjs'

const MiB = 1024 * 1024
// The allocators of musl and Windows keep freed pages, so their RSS peak is higher; the 256 MiB file still
// catches a buffered body.
const isMusl = process.platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime
const LIMIT = (isMusl || process.platform === 'win32' ? 128 : 64) * MiB

// Peak RSS growth while fn runs, sampled every 20 ms.
async function rssGrowth(fn) {
  globalThis.gc?.()
  const base = process.memoryUsage.rss()
  let peak = base
  const timer = setInterval(() => {
    peak = Math.max(peak, process.memoryUsage.rss())
  }, 20)
  try {
    const result = await fn()
    return { result, growth: peak - base }
  } finally {
    clearInterval(timer)
  }
}

test('AC-2: pipeline(file, res) to a stalled client keeps memory bounded; bytes hash-match', async (t) => {
  const file = path.join(os.tmpdir(), `rx08-${process.pid}.bin`)
  const want = createHash('sha256')
  const fd = fs.openSync(file, 'w')
  for (let i = 0; i < 256; i++) {
    const block = randomBytes(MiB)
    want.update(block)
    fs.writeSync(fd, block)
  }
  fs.closeSync(fd)
  const app = express()
  app.get('/file', async (req, res) => {
    res.setHeader('content-type', 'application/octet-stream')
    await pipeline(fs.createReadStream(file), res).catch(() => {})
  })
  const s = await start(app)
  try {
    const { result, growth } = await rssGrowth(
      () =>
        new Promise((resolve, reject) => {
          http.get(`${s.base}/file`, async (res) => {
            res.pause()
            await sleep(2000)
            const got = createHash('sha256')
            res.on('data', (c) => got.update(c))
            res.on('end', () => resolve(got.digest('hex')))
            res.on('error', reject)
            res.resume()
          })
        }),
    )
    assert.equal(result, want.digest('hex'))
    t.diagnostic(`peak RSS growth ${(growth / MiB).toFixed(1)} MiB`)
    assert.ok(growth < LIMIT, `RSS grew ${(growth / MiB).toFixed(0)} MiB`)
  } finally {
    await s.close()
    fs.rmSync(file, { force: true })
  }
})

test('AC-3: an upload to a handler that stalls mid-body keeps memory bounded; bytes arrive in order', async (t) => {
  const block = randomBytes(MiB)
  const total = 256
  const app = express()
  app.post('/up', async (req, res) => {
    const got = createHash('sha256')
    let n = 0
    for await (const c of req) {
      if (n === 0) await sleep(2000) // stall after the body started to flow
      got.update(c)
      n += c.length
    }
    res.json({ n, hash: got.digest('hex') })
  })
  const s = await start(app)
  try {
    const want = createHash('sha256')
    for (let i = 0; i < total; i++) want.update(block)
    const { result, growth } = await rssGrowth(
      () =>
        new Promise((resolve, reject) => {
          const req = http.request(
            `${s.base}/up`,
            { method: 'POST', headers: { 'content-length': total * MiB } },
            (res) => {
              let body = ''
              res.on('data', (c) => {
                body += c
              })
              res.on('end', () => resolve(JSON.parse(body)))
            },
          )
          req.on('error', reject)
          let i = 0
          const pump = () => {
            while (i < total) {
              i++
              if (!req.write(block)) return req.once('drain', pump)
            }
            req.end()
          }
          pump()
        }),
    )
    assert.deepEqual(result, { n: total * MiB, hash: want.digest('hex') })
    t.diagnostic(`peak RSS growth ${(growth / MiB).toFixed(1)} MiB`)
    assert.ok(growth < LIMIT, `RSS grew ${(growth / MiB).toFixed(0)} MiB`)
  } finally {
    await s.close()
  }
})

test('AC-4: write() returns false when full, drain follows, 10k random writes arrive intact', async () => {
  let seed = 7
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    return seed
  }
  const sent = createHash('sha256')
  const seen = { false: 0, drain: 0 }
  const app = express()
  app.get('/w', async (req, res) => {
    res.on('drain', () => seen.drain++)
    for (let i = 0; i < 10000; i++) {
      const chunk = Buffer.alloc(1 + (rand() % 8192), i & 0xff)
      sent.update(chunk)
      if (!res.write(chunk)) {
        seen.false++
        await new Promise((r) => res.once('drain', r))
      }
    }
    res.end()
  })
  const s = await start(app)
  try {
    const got = await new Promise((resolve, reject) => {
      http.get(`${s.base}/w`, async (res) => {
        res.pause()
        await sleep(300)
        const h = createHash('sha256')
        res.on('data', (c) => h.update(c))
        res.on('end', () => resolve(h.digest('hex')))
        res.on('error', reject)
        res.resume()
      })
    })
    assert.equal(got, sent.digest('hex'))
    assert.ok(seen.false > 0, 'write() returned false at least once')
    assert.equal(seen.drain, seen.false, 'one drain per false write')
  } finally {
    await s.close()
  }
})
