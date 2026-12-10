import assert from 'node:assert/strict'
import dc from 'node:diagnostics_channel'
import { test } from 'node:test'
import { express } from './_target.mjs'

const CHANNELS = ['http.server.response.created', 'http.server.request.start', 'http.server.response.finish']

test('AC-3: http.server.* channels publish once per request with Node payload keys, in Node order', async () => {
  const events = []
  const handlers = CHANNELS.map((name) => {
    const fn = (message) => events.push({ name, message })
    dc.subscribe(name, fn)
    return [name, fn]
  })
  const app = express()
  const inHandler = []
  app.get('/a', (req, res) => {
    inHandler.push({ req, res })
    events.push({ name: 'handler' })
    res.status(201).send('x')
  })
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s))
  })
  try {
    for (let i = 0; i < 2; i++) await (await fetch(`http://127.0.0.1:${server.address().port}/a?z=${i}`)).text()
    await new Promise((r) => setTimeout(r, 50))
  } finally {
    for (const [name, fn] of handlers) dc.unsubscribe(name, fn)
    await new Promise((r) => server.close(r))
  }

  assert.deepEqual(
    events.map((e) => e.name),
    [...Array(2)].flatMap(() => [...CHANNELS.slice(0, 2), 'handler', CHANNELS[2]]),
  )
  const keys = {
    'http.server.response.created': ['request', 'response'],
    'http.server.request.start': ['request', 'response', 'server', 'socket'],
    'http.server.response.finish': ['request', 'response', 'server', 'socket'],
  }
  for (const [i, { req, res }] of inHandler.entries()) {
    for (const e of events.filter((x) => x.message && x.message.request === req)) {
      assert.deepEqual(Object.keys(e.message).sort(), keys[e.name], e.name)
      assert.equal(e.message.response, res, `${e.name}: response`)
      if (e.message.server) {
        assert.equal(e.message.server, server, `${e.name}: server`)
        assert.equal(e.message.socket, req.socket, `${e.name}: socket`)
      }
    }
    assert.equal(events.filter((x) => x.message?.request === req).length, 3, `request ${i}`)
  }
  // The finish message arrives once the response has ended, with the status already set.
  const fin = events.find((e) => e.name === CHANNELS[2])
  assert.equal(fin.message.response.writableEnded, true)
  assert.equal(fin.message.response.statusCode, 201)
})
