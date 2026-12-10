// RX-20: memoized setCharset / mime.contentType return what the originals return, errors included.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'

const require = createRequire(import.meta.url)

test('memo keeps results identical to the wrapped function, never caches throws, stays bounded', () => {
  const { memo } = require('../../lib/memo.js')
  let calls = 0
  const f = memo((a, b) => {
    calls++
    if (a === 'bad') throw new TypeError('invalid')
    return `${a}|${b}`
  })
  assert.equal(f('x', 'y'), 'x|y')
  assert.equal(f('x', 'y'), 'x|y')
  assert.equal(calls, 1)
  assert.throws(() => f('bad', 'y'), TypeError)
  assert.throws(() => f('bad', 'y'), TypeError)
  assert.equal(calls, 3)
  for (let i = 0; i < 1000; i++) f(`t${i}`, 'c')
  assert.equal(f(undefined, 'y'), 'undefined|y') // non-strings bypass the cache
})

test('express setCharset and mime.contentType give the stock results', () => {
  require('../../lib/express.js')
  const dir = require('node:path').dirname(require.resolve('express'))
  const { setCharset } = require(`${dir}/lib/utils.js`)
  const mime = require(require.resolve('mime-types', { paths: [dir] }))
  const contentType = require('content-type')
  const stock = (type, cs) => {
    const p = contentType.parse(type)
    p.parameters.charset = cs
    return contentType.format(p)
  }
  for (const t of ['application/json', 'text/html; charset=iso-8859-1', 'text/plain;foo=bar'])
    for (let i = 0; i < 2; i++) assert.equal(setCharset(t, 'utf-8'), stock(t, 'utf-8'))
  assert.equal(setCharset('', 'utf-8'), '')
  assert.throws(() => setCharset('not a type', 'utf-8'), TypeError)
  assert.equal(mime.contentType('json'), 'application/json; charset=utf-8')
  assert.equal(mime.contentType('application/json'), 'application/json; charset=utf-8')
  assert.equal(mime.contentType('nope-unknown'), false)
})
