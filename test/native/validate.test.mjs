// RX-30 AC-1 and AC-3: `express.validate({ body })` answers an invalid body with 400 and no JS call on the lowered
// path, throws at setup for a schema outside the subset, and decides the same when the route stays in V8. Every case
// also runs on real express@5 (TARGET=express), where an Ajv middleware stands in for express.validate.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { express, isExpress, start } from '../integration/_target.mjs'

const require = createRequire(import.meta.url)
const native = isExpress ? undefined : require('../../index.js')
const Ajv2020 = require('ajv/dist/2020')
const ajv = new Ajv2020({ strictTypes: false })

const schema = {
  type: 'object',
  properties: {
    id: { type: 'integer', minimum: 1 },
    name: { type: 'string', minLength: 1, maxLength: 10 },
    tags: { type: 'array', items: { type: 'string' }, maxItems: 2 },
  },
  required: ['id', 'name'],
  additionalProperties: false,
}

// The factory a real app uses: express.validate on express-rs, the Ajv middleware on Express.
function validate(options) {
  if (!isExpress) return express.validate(options)
  const check = ajv.compile(options.body)
  return (req, res, next) => (check(req.body) ? next() : res.status(400).json({ errors: check.errors }))
}

// `lower: false` keeps every route in V8 (the JS check); `before` mounts a JS middleware, as a real app would.
async function serve({ lower = true, before = false } = {}) {
  const app = express()
  if (!isExpress) app[Symbol.for('express-rs.noLower')] = !lower
  app.use(express.json())
  if (before) app.use((req, res, next) => next())
  app.post('/v', validate({ body: schema }), (req, res) => res.json({ ok: req.body.id }))
  return start(app)
}

async function post(base, body, type = 'application/json') {
  const r = await fetch(`${base}/v`, { method: 'POST', headers: { 'content-type': type }, body })
  return { status: r.status, body: await r.text() }
}

const valid = '{"id":7,"name":"a","tags":["x"]}'
const invalid = [
  ['missing required', '{"id":7}'],
  ['wrong type', '{"id":7,"name":5}'],
  ['below minimum', '{"id":0,"name":"a"}'],
  ['too short', '{"id":7,"name":""}'],
  ['too many items', '{"id":7,"name":"a","tags":["x","y","z"]}'],
  ['item type', '{"id":7,"name":"a","tags":[1]}'],
  ['extra property', '{"id":7,"name":"a","x":1}'],
  ['not an object', '[]'],
]

test('AC-1: an invalid body is a 400 with 0 JS calls on the lowered path', { skip: isExpress }, async () => {
  const s = await serve()
  try {
    assert.equal((await post(s.base, valid)).status, 200)
    const first = await post(s.base, '{"id":7}')
    const before = native.jsDispatchCount()
    const again = await post(s.base, '{"id":7}')
    assert.equal(first.status, 400)
    assert.equal(again.status, 400)
    assert.equal(native.jsDispatchCount() - before, 0, 'the 400 woke V8')
    assert.deepEqual(JSON.parse(again.body), {
      errors: [{ instancePath: '', keyword: 'required', message: "must have required property 'name'" }],
    })
  } finally {
    await s.close()
  }
})

test('AC-3: an unsupported keyword or a prototype name throws at validate()', { skip: isExpress }, () => {
  for (const [body, needle] of [
    [{ pattern: 'a' }, 'pattern'],
    [{ items: { oneOf: [] } }, 'oneOf'],
    [{ $ref: '#/a' }, '$ref'],
    [{ properties: { constructor: { type: 'string' } } }, 'constructor'],
    [{ required: ['__proto__'] }, '__proto__'],
  ]) {
    assert.throws(
      () => express.validate({ body }),
      (err) => err.message.includes(needle),
      JSON.stringify(body),
    )
  }
  assert.throws(() => express.validate({}), TypeError)
  assert.throws(() => express.validate({ body: true }), TypeError)
})

test('AC-1: the JS check answers the same status and bytes as the lowered path', { skip: isExpress }, async () => {
  const lowered = await serve()
  const js = await serve({ lower: false })
  try {
    for (const [, body] of invalid) {
      const [a, b] = [await post(lowered.base, body), await post(js.base, body)]
      assert.deepEqual(a, b, body)
      assert.equal(a.status, 400, body)
    }
    assert.equal((await post(lowered.base, valid)).body, (await post(js.base, valid)).body)
  } finally {
    await lowered.close()
    await js.close()
  }
})

test('a JS middleware before the route keeps it in V8 and it still validates', { skip: isExpress }, async () => {
  const s = await serve({ before: true })
  try {
    const hits = native.loweredCount()
    assert.equal((await post(s.base, '{"id":7,"name":"a","x":1}')).status, 400)
    assert.equal(native.loweredCount(), hits, 'nothing lowered behind a JS middleware')
    assert.equal((await post(s.base, valid)).status, 200)
  } finally {
    await s.close()
  }
})

test('a body the JSON parser does not produce is validated as undefined', async () => {
  const s = await serve()
  try {
    // text/plain: express.json() skips it, so req.body is undefined and the schema's `type: object` fails.
    assert.equal((await post(s.base, valid, 'text/plain')).status, 400)
    // Malformed JSON is body-parser's 400 on both targets, before any validator runs.
    assert.equal((await post(s.base, '{"id":')).status, 400)
  } finally {
    await s.close()
  }
})

// The lowered path only checks a body when the JSON parser ran first: without it Express's `req.body` is undefined, so
// a route mounted before `express.json()` must stay in V8 rather than answer 200 from the parsed bytes.// A body that breaks two properties: Rust visits them in key order (its schema is a `BTreeMap`), so the JS check has
// to report the same first error or the two paths answer different bytes.
test('two failing properties report the same first error on both paths', { skip: isExpress }, async () => {
  const two = { type: 'object', properties: { z: { type: 'string' }, a: { type: 'string' } } }
  const run = async (lower) => {
    const app = express()
    app[Symbol.for('express-rs.noLower')] = !lower
    app.use(express.json())
    app.post('/v', express.validate({ body: two }), (req, res) => res.json({ ok: true }))
    const s = await start(app)
    try {
      return await post(s.base, '{"z":1,"a":1}')
    } finally {
      await s.close()
    }
  }
  const lowered = await run(true)
  assert.equal(lowered.status, 400)
  assert.deepEqual(lowered, await run(false))
  assert.equal(JSON.parse(lowered.body).errors[0].instancePath, '/a')
})

test('a route before express.json() is not lowered and validates undefined', async () => {
  const app = express()
  app.post('/v', validate({ body: schema }), (req, res) => res.json({ ok: req.body.id }))
  app.use(express.json())
  const s = await start(app)
  try {
    const hits = native?.loweredCount()
    assert.equal((await post(s.base, valid)).status, 400)
    if (native) assert.equal(native.loweredCount(), hits, 'answered without the parser')
  } finally {
    await s.close()
  }
})
