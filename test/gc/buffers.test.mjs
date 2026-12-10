// RX-06 AC-5: reply() takes string, Buffer and Uint8Array bodies through a borrowed view;
// the bytes on the wire match, including empty and 1 MiB bodies. Runs on both targets.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { express, start } from '../integration/_target.mjs'

const MIB = Buffer.alloc(1024 * 1024, 7)
const bodies = {
  string: ['héllo', Buffer.from('héllo')],
  'empty-string': ['', Buffer.alloc(0)],
  buffer: [Buffer.from([0, 1, 2, 255]), Buffer.from([0, 1, 2, 255])],
  'empty-buffer': [Buffer.alloc(0), Buffer.alloc(0)],
  uint8array: [new Uint8Array([9, 8, 7]), Buffer.from([9, 8, 7])],
  'mib-buffer': [MIB, MIB],
  'mib-uint8array': [new Uint8Array(MIB), MIB],
}

test('AC-5: every body type reaches the client byte for byte', async () => {
  const app = express()
  app.get('/:kind', (req, res) => res.end(bodies[req.params.kind][0]))
  const s = await start(app)
  try {
    for (const [kind, [, expected]] of Object.entries(bodies)) {
      const got = Buffer.from(await (await fetch(`${s.base}/${kind}`)).arrayBuffer())
      assert.ok(got.equals(expected), `${kind}: ${got.length} bytes, expected ${expected.length}`)
    }
  } finally {
    await s.close()
  }
})
