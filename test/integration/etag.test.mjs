// RX-20: lib/etag.js must give the same ETag bytes (and errors) as the etag package express ships.
import assert from 'node:assert/strict'
import { statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const { etag, original } = require('../../lib/etag.js')

test('etag output matches the etag package for strings, buffers, weak/strong, stats and errors', () => {
  const entities = [
    '',
    'a',
    'hello world',
    'ünïcødé ✓ 🚀',
    'x'.repeat(100_000),
    Buffer.from([]),
    Buffer.from([0, 255, 1, 2]),
  ]
  for (const e of entities)
    for (const opts of [undefined, {}, { weak: true }, { weak: false }]) assert.equal(etag(e, opts), original(e, opts))
  const stats = statSync(fileURLToPath(import.meta.url))
  assert.equal(etag(stats), original(stats))
  assert.equal(etag(stats, { weak: false }), original(stats, { weak: false }))
  for (const bad of [null, undefined, 42, new Uint8Array(2)]) assert.throws(() => etag(bad), TypeError)
})

test('express gets the fast etag through the require cache', () => {
  require('../../lib/express.js')
  const file = require.resolve('etag', { paths: [require('node:path').dirname(require.resolve('express'))] })
  assert.equal(require(file), etag)
})
