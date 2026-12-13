// RX-25 AC-2: an input the IR does not model hands the untouched request to V8 before any byte is sent; the reply
// is Express's, and the deopt counter grows. Every case also runs on real express@5 (TARGET=express).
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { express, isExpress, start } from '../integration/_target.mjs'

const native = isExpress ? undefined : createRequire(import.meta.url)('../../index.js')
const stats = () => (native ? [native.loweredCount(), native.loweredDeoptCount(), native.jsDispatchCount()] : [0, 0, 0])

function makeApp() {
  const app = express()
  app.get('/u/:id', (req, res) => res.json({ id: req.params.id, q: req.query.q }))
  // `req.query.n` is a string, so `<` against a number is the one comparison the VM cannot model:
  // it deopts per request and V8 answers with JS's string-to-number conversion.
  app.get('/v/:id', (req, res) => {
    if (req.query.n < 5) return res.json({ low: true, id: req.params.id })
    return res.json({ low: false, id: req.params.id })
  })
  return app
}

// [path, expected status, expected body, deopts to V8?]
const cases = [
  ['/u/1?q=a', 200, '{"id":"1","q":"a"}', false],
  ['/u/1', 200, '{"id":"1"}', false],
  ['/u/1?q=a&q=b', 200, '{"id":"1","q":["a","b"]}', true],
  ['/u/1?q=a&z=1&q=b', 200, '{"id":"1","q":["a","b"]}', true],
  ['/u/1?q=%zz', 200, null, true],
  ['/u/1?q=%E0%A4%A', 200, null, true],
  ['/u/%zz', 400, null, true],
  ['/u/%E0%A4%A?q=a', 400, null, true],
  ['/u/1?q=ok&x=%zz', 200, '{"id":"1","q":"ok"}', false], // an unread key never decodes,
  ['/v/1?n=3', 200, '{"low":true,"id":"1"}', true], // string < number: V8 decides
  ['/v/1?n=9', 200, '{"low":false,"id":"1"}', true],
  ['/v/1', 200, '{"low":false,"id":"1"}', true], // undefined < 5 is false in JS
]

for (const [path, status, body, deopt] of cases) {
  test(`AC-2: ${path} -> ${status}${deopt ? ' (deopt to V8)' : ' (lowered)'}`, async () => {
    const s = await start(makeApp())
    try {
      const [hits0, deopts0, js0] = stats()
      const r = await fetch(s.base + path)
      const [hits1, deopts1, js1] = stats()
      assert.equal(r.status, status)
      if (body !== null) assert.equal(await r.text(), body)
      else await r.text()
      if (native) {
        assert.equal(deopts1 - deopts0, deopt ? 1 : 0, 'deopt counter')
        assert.equal(hits1 - hits0, deopt ? 0 : 1, 'lowered counter')
        assert.equal(js1 - js0, deopt ? 1 : 0, 'JS calls')
      }
    } finally {
      await s.close()
    }
  })
}

test('AC-2: a deopt sends no byte before V8 answers (one response, one status line)', { skip: isExpress }, async () => {
  const s = await start(makeApp())
  try {
    const r = await fetch(`${s.base}/u/1?q=a&q=b`)
    assert.equal(r.status, 200)
    assert.deepEqual(await r.json(), { id: '1', q: ['a', 'b'] })
    assert.equal(r.headers.get('x-powered-by'), 'Express')
  } finally {
    await s.close()
  }
})
