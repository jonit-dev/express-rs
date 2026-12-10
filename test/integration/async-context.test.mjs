import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import http from 'node:http'
import { test } from 'node:test'
import { express, start } from './_target.mjs'

// Node (TARGET=express) decides what is visible: every point listed here keeps the store there.
// Points Node leaves empty (socket-driven chunks after the first, aborts) are not asserted.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function observe({ method = 'GET', body, slow = false, inListen = false, handler }) {
  const als = new AsyncLocalStorage()
  const seen = {}
  const obs = (k) => {
    seen[k] = als.getStore()?.id
  }
  const app = express()
  app.use((req, res, next) => (inListen ? next() : als.run({ id: 'mw' }, next)))
  app.all('/p', (req, res) => handler(req, res, obs))
  const s = await (inListen ? als.run({ id: 'listen' }, () => start(app)) : start(app))
  await new Promise((resolve, reject) => {
    const r = http.request(`${s.base}/p`, { method }, (res) => {
      if (slow) {
        res.pause()
        setTimeout(() => res.resume(), 100)
      } else res.resume()
      res.on('end', resolve)
    })
    r.on('error', reject)
    r.end(body)
  })
  await sleep(50)
  await s.close()
  return seen
}

test('AC-2: store is visible after await, and in finish/close of a response ended in the handler', async () => {
  const seen = await observe({
    handler: async (req, res, obs) => {
      await sleep(5)
      obs('afterAwait')
      req.on('close', () => obs('reqClose'))
      res.on('finish', () => obs('finish'))
      res.on('close', () => obs('resClose'))
      res.send('ok')
    },
  })
  assert.deepEqual(seen, { afterAwait: 'mw', finish: 'mw', resClose: 'mw', reqClose: 'mw' })
})

test('AC-2: store is visible in req data/end for a body that arrived before the listeners', async () => {
  const seen = await observe({
    method: 'POST',
    body: 'abc',
    handler: async (req, res, obs) => {
      await sleep(30)
      req.on('data', () => obs('data'))
      await new Promise((r) => req.on('end', r))
      obs('end')
      res.on('finish', () => obs('finish'))
      res.on('close', () => obs('resClose'))
      res.send('ok')
    },
  })
  assert.deepEqual(seen, { data: 'mw', end: 'mw', finish: 'mw', resClose: 'mw' })
})

test('AC-2: store is visible while iterating the request body', async () => {
  const seen = await observe({
    method: 'POST',
    body: 'abc',
    handler: async (req, res, obs) => {
      for await (const _ of req) obs('iter')
      obs('afterIter')
      res.send('ok')
    },
  })
  assert.deepEqual(seen, { iter: 'mw', afterIter: 'mw' })
})

test('AC-2: store is visible in drain and in the close that follows', async () => {
  const seen = await observe({
    slow: true,
    handler: (req, res, obs) => {
      res.on('close', () => obs('resClose'))
      const big = Buffer.alloc(1 << 20, 97)
      let n = 0
      while (res.write(big) && n++ < 200);
      res.once('drain', () => {
        obs('drain')
        res.end()
      })
    },
  })
  assert.deepEqual(seen, { drain: 'mw', resClose: 'mw' })
})

test('AC-2: a store active when listen() ran reaches every request callback', async () => {
  const seen = await observe({
    inListen: true,
    handler: (req, res, obs) => {
      obs('handler')
      res.on('finish', () => obs('finish'))
      res.on('close', () => obs('close'))
      res.send('ok')
    },
  })
  assert.deepEqual(seen, { handler: 'listen', finish: 'listen', close: 'listen' })
})
