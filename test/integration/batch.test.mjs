// RX-23 AC-4: the Tokio lane hands JS every request queued since its last entry, in one call.
import assert from 'node:assert/strict'
import http from 'node:http'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { express, isExpress, onUv, start } from './_target.mjs'

const skip = isExpress || onUv // the batched queue is the Tokio lane's; the uv lane runs JS on its own thread
const { jsDispatchCount, jsEntryCount, replyFlushCount, replyFrameCount } = createRequire(import.meta.url)(
  '../../index.js',
)

function makeApp() {
  const app = express()
  app[Symbol.for('express-rs.noLower')] = true // these tests count JS entries; RX-25 would answer this route in Rust
  app.get('/users/:id', (req, res) => res.json({ id: req.params.id, q: req.query.q }))
  return app
}

test('AC-4: 100 connections make fewer JS entries than requests', { skip }, async () => {
  const s = await start(makeApp())
  const agent = new http.Agent({ keepAlive: true, maxSockets: 100 })
  try {
    const total = 4000
    const [reqs0, entries0] = [jsDispatchCount(), jsEntryCount()]
    const [flushes0, frames0] = [replyFlushCount(), replyFrameCount()]
    let next = 0
    const bad = []
    const worker = async () => {
      while (next < total) {
        const i = next++
        const res = await fetchText(`${s.base}/users/${i}?q=x`, agent)
        if (res !== `{"id":"${i}","q":"x"}`) bad.push([i, res])
      }
    }
    await Promise.all(Array.from({ length: 100 }, worker))
    const [reqs, entries] = [jsDispatchCount() - reqs0, jsEntryCount() - entries0]
    assert.deepEqual(bad, [])
    assert.equal(reqs, total)
    assert.equal(replyFrameCount() - frames0, total)
    assert.equal(replyFlushCount() - flushes0, entries)
    assert.ok(entries > 0 && entries < reqs, `${entries} JS entries for ${reqs} requests`)
  } finally {
    agent.destroy()
    await s.close()
  }
})

test('AC-4: a lone request is one JS entry, no waiting for a batch to fill', { skip }, async () => {
  const s = await start(makeApp())
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
  try {
    const [reqs0, entries0] = [jsDispatchCount(), jsEntryCount()]
    for (let i = 0; i < 20; i++)
      assert.equal(await fetchText(`${s.base}/users/${i}?q=x`, agent), `{"id":"${i}","q":"x"}`)
    assert.equal(jsDispatchCount() - reqs0, 20)
    assert.equal(jsEntryCount() - entries0, 20)
  } finally {
    agent.destroy()
    await s.close()
  }
})

test('only synchronous one-shot replies enter the flush', { skip: isExpress }, async () => {
  const app = express()
  app[Symbol.for('express-rs.noLower')] = true
  app.get('/buffer', (_req, res) => {
    const body = Buffer.from('original')
    res.end(body)
    body.fill(0)
  })
  app.get('/stream', (_req, res) => {
    res.flushHeaders()
    res.end('stream')
  })
  app.get('/deferred', (_req, res) => {
    setImmediate(() => res.end('deferred'))
  })
  app.get('/destroy', (_req, res) => res.destroy())
  const s = await start(app)
  try {
    const [flushes0, frames0] = [replyFlushCount(), replyFrameCount()]
    assert.equal(await fetchText(`${s.base}/buffer`), 'original')
    assert.equal(await fetchText(`${s.base}/stream`), 'stream')
    assert.equal(await fetchText(`${s.base}/deferred`), 'deferred')
    await assert.rejects(fetchText(`${s.base}/destroy`), { code: 'ECONNRESET' })
    assert.equal(replyFlushCount() - flushes0, 1)
    assert.equal(replyFrameCount() - frames0, 1)
  } finally {
    await s.close()
  }
})

function fetchText(url, agent) {
  return new Promise((resolve, reject) => {
    http
      .get(url, { agent }, (res) => {
        let body = ''
        res.on('data', (c) => (body += c))
        res.on('end', () => resolve(body))
      })
      .on('error', reject)
  })
}
