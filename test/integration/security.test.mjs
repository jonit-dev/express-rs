// RX-11 AC-6: no ReDoS on parametric routes, and urlencoded keeps qs's depth and parameter limits.
// Express decides what is correct: the same requests run against real express in-process as the oracle.

import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { rawGet } from '../native/_helpers.mjs'
import { express, start } from './_target.mjs'

const realExpress = createRequire(import.meta.url)('express')

const median = (xs) => [...xs].sort((a, b) => a - b)[xs.length >> 1]

async function timed(base, path) {
  const t = performance.now()
  const r = await rawGet(base, path)
  return { r, ms: performance.now() - t }
}

test('/:a-:b: dash-heavy paths answer fast (no ReDoS) and match express', async () => {
  const mk = (factory) => {
    const app = factory()
    app.get('/:a-:b', (req, res) => res.json(req.params))
    app.get('/c/:x', (req, res) => res.json(req.params))
    return app
  }
  const sample = async (base, path, list) => {
    const { r, ms } = await timed(base, path)
    assert.notEqual(r.status, 431, 'the path must reach the router, not the header cap')
    list.push(ms)
  }
  // Medians of 7 requests each, taken alternately: a host stall hits both paths alike.
  const medians = async (base, path, controlPath) => {
    const [times, controls] = [[], []]
    await sample(base, path, [])
    await sample(base, controlPath, []) // warm up
    for (let i = 0; i < 7; i++) {
      await sample(base, path, times)
      await sample(base, controlPath, controls)
    }
    return [median(times), median(controls)]
  }
  const s = await start(mk(express))
  const o = await start(mk(realExpress))
  try {
    // 10,000 chars fits Node's 16 KB header cap: exact parity, and these paths reach the router for the timing below.
    for (const path of [`/${'-'.repeat(10_000)}`, `/${'a-'.repeat(5000)}b`, `/${'-'.repeat(5000)}x`, '/-', '/a-']) {
      const got = await rawGet(s.base, path)
      const want = await rawGet(o.base, path)
      assert.equal(got.status, want.status, path.slice(0, 20))
      assert.equal(got.text.split('\r\n\r\n')[1], want.text.split('\r\n\r\n')[1], path.slice(0, 20))
    }
    // Timed paths stay under the 16 KB cap, so the router runs (a 431 answer is a failure). The bound is 5x a plain
    // request of the same size measured in the same run (2 ms floor): a busy host slows both alike, while a
    // quadratic ReDoS at n = 10,000 takes 100 ms or more.
    for (const path of [`/${'-'.repeat(10_000)}`, `/${'a-'.repeat(5000)}b`, `/${'-'.repeat(10_000)}!`]) {
      const [ms, control] = await medians(s.base, path, `/c/${'a'.repeat(10_000)}`)
      assert.ok(
        ms < 5 * Math.max(control, 2),
        `median ${ms.toFixed(1)} ms for ${path.slice(0, 12)} (control ${control.toFixed(1)} ms)`,
      )
    }
  } finally {
    await s.close()
    await o.close()
  }
})

// Node rejects a request line over its 16 KB header cap with 431, before any route runs.
test('a 50,000-char path is rejected with 431 before routing', async () => {
  let routed = false
  const app = express()
  app.get('/:a-:b', (req, res) => {
    routed = true
    res.json({ n: req.params.a.length + req.params.b.length })
  })
  const s = await start(app)
  try {
    const r = await rawGet(s.base, `/${'-'.repeat(50_000)}`)
    assert.equal(r.status, 431)
    assert.equal(routed, false)
  } finally {
    await s.close()
  }
})

const nested = (levels, leaf = 'v') => `a${'[b]'.repeat(levels)}=${leaf}`

function bodyApp(factory, { opts, pad }) {
  const app = factory()
  // A pass-through layer before the parser keeps Rust from buffering: the stream path.
  if (pad) app.use((req, res, next) => next())
  app.use(factory.urlencoded(opts))
  app.post('/', (req, res) => res.json({ body: req.body }))
  app.use((err, req, res, next) => res.status(err.status ?? 500).json({ type: err.type, message: err.message }))
  return app
}

function post(base, body) {
  return fetch(base, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body })
}

const out = async (r) => ({ status: r.status, json: await r.json() })

const LIMITS = { limit: '5mb' }
const CASES = [
  ['depth 1,000 default extended false (flat keys)', { ...LIMITS }, nested(1000)],
  ['depth 1,000 extended', { ...LIMITS, extended: true }, nested(1000)],
  ['depth 32 extended (at the limit)', { ...LIMITS, extended: true }, nested(32)],
  ['depth 33 extended (over the limit)', { ...LIMITS, extended: true }, nested(33)],
  ['depth 1,000 with depth option 2000', { ...LIMITS, extended: true, depth: 2000 }, nested(1000)],
  ['depth 5 with depth option 3', { ...LIMITS, extended: true, depth: 3 }, nested(5)],
  [
    '1,001 params (over parameterLimit)',
    { ...LIMITS, extended: true },
    Array.from({ length: 1001 }, (_, i) => `k${i}=1`).join('&'),
  ],
  [
    '1,000 params (at parameterLimit)',
    { ...LIMITS, extended: true },
    Array.from({ length: 1000 }, (_, i) => `k${i}=1`).join('&'),
  ],
  ['6 params with parameterLimit 5', { ...LIMITS, parameterLimit: 5 }, 'a=1&b=2&c=3&d=4&e=5&f=6'],
  [
    'large body, deep key at the end',
    { ...LIMITS, extended: true },
    `${'x=1&'.repeat(200)}${nested(1000, 'y'.repeat(300_000))}`,
  ],
  ['large body, valid', { ...LIMITS, extended: true }, `big=${'y'.repeat(600_000)}&${nested(10)}`],
]

for (const pad of [false, true]) {
  for (const [name, opts, body] of CASES) {
    test(`urlencoded ${pad ? 'streamed' : 'Rust-buffered'}: ${name} matches express`, async () => {
      const s = await start(bodyApp(express, { opts, pad }))
      const o = await start(bodyApp(realExpress, { opts, pad }))
      try {
        const got = await out(await post(s.base, body))
        const want = await out(await post(o.base, body))
        assert.equal(got.status, want.status)
        assert.deepEqual(got.json, want.json)
      } finally {
        await s.close()
        await o.close()
      }
    })
  }
}

test('urlencoded depth: 1,000 nested levels with extended:true is rejected (400), not parsed', async () => {
  const s = await start(bodyApp(express, { opts: { extended: true }, pad: false }))
  try {
    const r = await out(await post(s.base, nested(1000)))
    assert.equal(r.status, 400)
    assert.equal(r.json.type, 'querystring.parse.rangeError')
  } finally {
    await s.close()
  }
})
