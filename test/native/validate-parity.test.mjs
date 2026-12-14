// RX-30 AC-2: express.validate({ body }) accepts and rejects exactly the bodies Ajv 2020 does, for every supported
// keyword. Ajv computes the expected decision in-process; the server answers 200 (valid) or 400 (invalid). On
// TARGET=express the same route runs an Ajv middleware, so both targets share the app code.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { express, isExpress, start } from '../integration/_target.mjs'

const require = createRequire(import.meta.url)
const Ajv2020 = require('ajv/dist/2020')
const ajv = new Ajv2020({ strictTypes: false })
const native = isExpress ? undefined : require('../../index.js')

// [schema, JSON texts of the value under test]. Each value is tested nested as {"v": <value>}; object and array
// values are also tested as the whole body.
const cases = [
  [{ type: 'string' }, ['"a"', '""', '1', 'null', 'true', '[]', '{}']],
  [{ type: 'number' }, ['1', '1.5', '-0', '1e3', '"1"', 'null', '1e400']],
  [{ type: 'integer' }, ['1', '1.0', '1.5', '-3', '1e2', '"1"', '9007199254740993', '1e400']],
  [{ type: 'boolean' }, ['true', 'false', '0', '"true"']],
  [{ type: 'null' }, ['null', '0', '""', '{}']],
  [{ type: 'array' }, ['[]', '[1]', '{}', '"[]"']],
  [{ type: 'object' }, ['{}', '{"a":1}', '[]', 'null']],
  [{ type: ['string', 'null'] }, ['"a"', 'null', '1']],
  [{ type: ['integer', 'boolean'] }, ['1', 'true', '1.5', '"x"']],
  [{ enum: ['a', 'b', 1, null] }, ['"a"', '"c"', '1', '1.0', 'null', 'false', '"1"']],
  [{ enum: [[1, 2], { a: 1 }] }, ['[1,2]', '[2,1]', '{"a":1}', '{"a":1,"b":2}', '{"a":1.0}', '[1,2,3]']],
  [{ const: 'x' }, ['"x"', '"y"', 'null']],
  [
    { const: { a: [1, { b: null }] } },
    ['{"a":[1,{"b":null}]}', '{"a":[1,{"b":0}]}', '{"a":[1]}', '{"a":[1,{"b":null}],"c":1}'],
  ],
  [{ const: 0 }, ['0', '-0', '0.0', 'false', '"0"']],
  [{ const: true }, ['true', '1']],
  [{ minimum: 1 }, ['1', '0.999', '2', '"5"', 'null']],
  [{ maximum: 10 }, ['10', '10.0001', '-1', '"x"']],
  [{ type: 'number', minimum: -5, maximum: 5 }, ['-5', '5', '5.5', '-6', '0', '-5.000001']],
  [{ type: 'integer', minimum: 0, maximum: 100 }, ['0', '100', '101', '50.5', '-1']],
  [{ minLength: 2 }, ['"ab"', '"a"', '""', '"é"', '"😀😀"', '"😀"', '5']],
  [{ maxLength: 3 }, ['"abc"', '"abcd"', '"😀😀😀"', '"😀😀😀😀"', '[]']],
  [{ type: 'string', minLength: 1, maxLength: 1 }, ['"a"', '""', '"ab"', '"\\u0000"', '"\\ud83d\\ude00"']],
  [{ items: { type: 'number' } }, ['[]', '[1,2]', '[1,"2"]', '{}', '"x"']],
  [{ minItems: 1 }, ['[]', '[0]', '{}']],
  [{ maxItems: 2 }, ['[1,2]', '[1,2,3]', '"abc"']],
  [
    { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, maxItems: 3 },
    ['["a"]', '[]', '["a","b","c","d"]', '[""]', '["a",1]'],
  ],
  [{ items: { enum: [1, 2] } }, ['[1,2,1]', '[3]', '[]']],
  [{ items: { items: { type: 'integer' } } }, ['[[1],[2,3]]', '[[1.5]]', '[1]']],
  [{ type: 'object', required: ['a'] }, ['{"a":1}', '{}', '{"b":1}', '{"a":null}']],
  [{ properties: { a: { type: 'string' } } }, ['{"a":"x"}', '{"a":1}', '{}', '[]', '1']],
  [
    { properties: { a: { type: 'integer' } }, required: ['a'], additionalProperties: false },
    ['{"a":1}', '{"a":1,"b":2}', '{}', '{"a":"1"}'],
  ],
  [{ type: 'object', additionalProperties: true }, ['{"x":1}', '{}']],
  [{ additionalProperties: false }, ['{}', '{"a":1}', '[]', '"x"']],
  [{ required: ['a', 'b'] }, ['{"a":1,"b":2}', '{"a":1}', '[]', '"a"']],
  [
    {
      type: 'object',
      properties: {
        u: {
          type: 'object',
          properties: { id: { type: 'integer' }, name: { type: 'string', minLength: 1 } },
          required: ['id', 'name'],
        },
      },
      required: ['u'],
    },
    [
      '{"u":{"id":1,"name":"a"}}',
      '{"u":{"id":1}}',
      '{"u":{"id":1.5,"name":"a"}}',
      '{"u":{"id":1,"name":""}}',
      '{"u":null}',
    ],
  ],
  [
    {
      type: 'object',
      properties: { items: { type: 'array', items: { type: 'number' }, minItems: 1, maxItems: 100 } },
      required: ['items'],
    },
    ['{"items":[1]}', '{"items":[]}', '{"items":["1"]}', '{"items":1}'],
  ],
  [{ properties: { 'a-b': { const: 1 }, é: { type: 'null' } } }, ['{"a-b":1,"é":null}', '{"a-b":2}', '{"é":0}']],
]

const pairs = []
cases.forEach(([schema, values], i) => {
  for (const value of values) {
    pairs.push({ path: `/n${i}`, text: `{"v":${value}}` })
    if (/^[[{]/.test(value)) pairs.push({ path: `/t${i}`, text: value })
  }
})
const schemaFor = (path) => {
  const [schema] = cases[+path.slice(2)]
  return path[1] === 't' ? schema : { type: 'object', properties: { v: schema }, required: ['v'] }
}

// TARGET=express: the Ajv middleware an Express app would use in place of express.validate.
function ajvValidate({ body }) {
  const check = ajv.compile(body)
  return (req, res, next) => (check(req.body) ? next() : res.status(400).json({ errors: check.errors }))
}

// The whole corpus against one app: the pairs whose answer differs from Ajv's.
async function mismatches(lower) {
  const validate = isExpress ? ajvValidate : express.validate
  assert.equal(typeof validate, 'function', 'express.validate is not implemented')
  const app = express()
  // RX-30 Phase 2: with lowering off every route answers through the JS check, which must decide the same.
  if (!isExpress) app[Symbol.for('express-rs.noLower')] = !lower
  app.use(express.json())
  for (const path of new Set(pairs.map((p) => p.path))) {
    app.post(path, validate({ body: schemaFor(path) }), (req, res) => res.json({ ok: true }))
  }
  const s = await start(app)
  try {
    const hits = native?.loweredCount()
    const wrong = []
    for (const { path, text } of pairs) {
      const want = ajv.validate(schemaFor(path), JSON.parse(text)) ? 200 : 400
      const r = await fetch(s.base + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: text,
      })
      await r.arrayBuffer()
      if (r.status !== want) wrong.push(`${path} ${text}: got ${r.status}, Ajv ${want}`)
    }
    // Each test runs one app in one process: the corpus proves the Rust check when it lowered, the JS one when not.
    if (native) assert.equal(native.loweredCount() > hits, lower, `lowering ${lower ? 'on' : 'off'}`)
    return wrong
  } finally {
    await s.close()
  }
}

test('AC-2: accept/reject decisions match Ajv 2020 on the corpus', async () => {
  assert.ok(pairs.length >= 200, `corpus has ${pairs.length} pairs`)
  assert.deepEqual(await mismatches(true), [])
})

// Express has no lowering to turn off: both targets would run Ajv twice.
test('AC-2: the JS check decides the same when lowering is off', { skip: isExpress }, async () => {
  assert.deepEqual(await mismatches(false), [])
})
