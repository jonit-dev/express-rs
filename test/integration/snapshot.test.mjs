// express.snapshot(): a frozen JSON copy that Rust serializes again for every reply.
// The Express oracle uses a frozen JSON copy, so both targets must send the same bytes.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { express, isExpress, start } from './_target.mjs'

const require = createRequire(import.meta.url)
const freeze = (v) => {
  if (v !== null && typeof v === 'object') for (const k of Object.keys(v)) freeze(v[k])
  return Object.freeze(v)
}
const snapshot = isExpress ? (v) => freeze(JSON.parse(JSON.stringify(v))) : express.snapshot

const data = {
  text: 'quote " slash \\ line\n tab\t nul\u0000 del\u007f é 😀 -0e1 </script>',
  numbers: [0, -0, 3.5, 70, -12.25, 0.1, 1e-7, 1e-6, 1e21, 1e20, 5e-324, 1.7976931348623157e308, 2 ** 60],
  ['__proto__']: { nested: [true, false, null, [], {}] },
  10: 'integer key',
  b: 'insertion order',
}

// One GET route per app, so compact JSON dispatch can serve it.
async function serve(t, handler) {
  const app = express()
  const counter = {}
  app.get('/', handler)
  const { base, close } = await start(app)
  t.after(close)
  counter.get = async () => {
    const r = await fetch(base)
    assert.equal(r.status, 200)
    const text = await r.text()
    assert.equal(r.headers.get('content-length'), String(Buffer.byteLength(text)))
    return text
  }
  return counter
}

test('snapshots send the same bytes as JSON.stringify at the top level or in any property', async (t) => {
  const a = snapshot(data)
  const b = snapshot([1, 'two', { three: 3 }])
  const lone = snapshot({ bad: '\ud800' })
  const tie = snapshot([662936471232937.25]) // JS rounds the tie to even, Rust's formatter does not
  assert.ok(
    Object.isFrozen(a) &&
      Object.isFrozen(a.numbers) &&
      Object.isFrozen(Object.getOwnPropertyDescriptor(a, '__proto__').value),
  )
  assert.throws(() => a.numbers.push(1), TypeError)
  // Probe: only the compact reply looks snapshots up. Ordinary res.json calls JSON.stringify directly.
  const lookups = new Map([a, b, lone].map((s) => [s, 0]))
  const get = WeakMap.prototype.get
  WeakMap.prototype.get = function (key) {
    if (lookups.has(key)) lookups.set(key, lookups.get(key) + 1)
    return get.call(this, key)
  }
  t.after(() => {
    WeakMap.prototype.get = get
  })
  let n = 0
  const top = await serve(t, (_req, res) => res.json(a))
  const many = await serve(t, (_req, res) => res.json({ first: b, s: '-0e1', n: ++n, a, u: undefined, b }))
  const bad = await serve(t, (_req, res) => res.json({ lone, tie, n: ++n }))
  assert.equal(await top.get(), JSON.stringify(data))
  assert.equal(await many.get(), JSON.stringify({ first: b, s: '-0e1', n: 1, a: data, b }))
  assert.equal(await many.get(), JSON.stringify({ first: b, s: '-0e1', n: 2, a: data, b }))
  assert.equal(await bad.get(), JSON.stringify({ lone: { bad: '\ud800' }, tie: [662936471232937.25], n: 3 }))
  if (!isExpress) assert.deepEqual([...lookups.values()], [2, 6, 1], 'compact JSON dispatch of objects')
})

test('deep-frozen data takes the Rust path without express.snapshot()', async (t) => {
  const items = freeze([{ id: 1, name: 'a', price: 3.5, tags: ['x', 'é'] }])
  const shallow = Object.freeze([{ id: 2 }]) // the inner object can still change
  let calls = 0
  const getter = Object.freeze({
    get n() {
      return calls
    },
  })
  const date = freeze({ at: new Date(0) })
  const nan = freeze({ x: NaN, y: [Infinity] })
  const added = new Set()
  const set = WeakMap.prototype.set
  WeakMap.prototype.set = function (key, value) {
    added.add(key)
    return set.call(this, key, value)
  }
  t.after(() => {
    WeakMap.prototype.set = set
  })
  let n = 0
  const reply = await serve(t, (_req, res) => res.json({ n: ++n, items, shallow, getter, date, nan }))
  for (let i = 1; i <= 3; i++) {
    assert.equal(await reply.get(), JSON.stringify({ n: i, items, shallow, getter, date, nan }))
    shallow[0].id++
    calls++
  }
  const kept = [items, shallow, getter, date, nan].map((v) => added.has(v))
  if (!isExpress) assert.deepEqual(kept, [true, false, false, false, false], 'only plain deep-frozen data goes to Rust')
})

test('raw JSON that looks like a snapshot marker is sent as written', async (t) => {
  const items = snapshot([{ id: 1 }])
  const forged = [JSON.rawJSON('-0e1'), JSON.rawJSON('-0e4294967295')]
  const reply = await serve(t, (_req, res) => res.json({ items, forged }))
  for (let i = 0; i < 2; i++) assert.equal(await reply.get(), '{"items":[{"id":1}],"forged":[-0e1,-0e4294967295]}')
})

test('tiny snapshots as long as their markers are still spliced', async (t) => {
  for (const tiny of [[], [1], [12], [123], [1234], [12345]]) {
    const one = snapshot(tiny)
    const reply = await serve(t, (_req, res) => res.json({ one }))
    assert.equal(await reply.get(), JSON.stringify({ one: tiny }))
  }
})

test('a snapshot keeps its values after the source changes, and replacing it updates replies', async (t) => {
  const source = [{ id: 1, name: 'one' }]
  let items = snapshot(source)
  source[0].name = 'changed'
  const app = express()
  app.get('/items', (_req, res) => res.json({ items }))
  const { base, close } = await start(app)
  t.after(close)
  assert.equal(await (await fetch(`${base}/items`)).text(), '{"items":[{"id":1,"name":"one"}]}')
  items = snapshot(source)
  assert.equal(await (await fetch(`${base}/items`)).text(), '{"items":[{"id":1,"name":"changed"}]}')
})

test('the realistic stack logs the full snapshot length and counts compact dispatch', async (t) => {
  const items = snapshot(Array.from({ length: 40 }, (_, i) => ({ id: i, name: `item-${i}`, price: i * 3.5 })))
  const lines = []
  const stats = {}
  const app = express()
  app[Symbol.for('express-rs.pipelineStats')] = stats
  app.use((isExpress ? require('helmet') : express.helmet)())
  app.use((isExpress ? require('cors') : express.cors)())
  app.use((isExpress ? require('cookie-parser') : express.cookieParser)())
  app.use(express.json())
  app.use((isExpress ? require('morgan') : express.accessLog)('combined', { stream: { write: (l) => lines.push(l) } }))
  let hits = 0
  app.get('/api/items/:id', (req, res) => res.json({ id: req.params.id, sid: req.cookies.sid, n: ++hits, items }))
  const { base, close } = await start(app)
  t.after(close)
  for (let n = 1; n <= 3; n++) {
    const r = await fetch(`${base}/api/items/7`, { headers: { cookie: 'sid=abc', origin: 'https://app.example' } })
    const text = await r.text()
    assert.equal(text, JSON.stringify({ id: '7', sid: 'abc', n, items }))
    assert.ok(r.headers.has('content-security-policy') && r.headers.get('etag').startsWith('W/'))
    await new Promise(setImmediate)
    assert.equal(lines.length, n)
    assert.ok(lines[n - 1].includes(`" 200 ${Buffer.byteLength(text)} `))
  }
  if (!isExpress) assert.equal(stats.stack, 3)
})
