// audit native-mw-8: the native static ETag and Last-Modified follow `send`: Node's stat Date rounds mtimeMs to a whole
// millisecond, and send formats ETag and Last-Modified from that Date. A truncated mtime gave another ETag, so the
// If-Range of a client that had the native answer never matched the JS `send` that serves Range requests.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { express, start } from '../integration/_target.mjs'

// Seconds with a fractional part; 0.7006 s is 700.6 ms (rounds up), 0.9996 s crosses the second (rounds up to 1.000).
// The last one sits 50 ns below the 0.5 ms boundary: Node rounds in doubles (244 ns steps at this size) and rounds it
// up, so integer nanosecond math would disagree. utimes cannot set nanoseconds; `touch -d @sec.nsec` can (Linux).
const touchable = process.platform === 'linux'
for (const mtime of [1700000000.7006, 1700000000.9996, 1700000000.2004, '1700000000.700499950']) {
  const exact = typeof mtime === 'string'
  test(`static ETag and Last-Modified equal send's for mtime ${mtime}; If-Range with Range gives 206`, {
    skip: exact && !touchable,
  }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rx-mtime-'))
    const file = join(dir, 'a.txt')
    writeFileSync(file, 'hello static\n')
    if (exact) execFileSync('touch', ['-d', `@${mtime}`, file])
    else utimesSync(file, mtime, mtime)
    const date = statSync(file).mtime // send builds both validators from this Date
    const etag = `W/"${statSync(file).size.toString(16)}-${date.getTime().toString(16)}"`
    const app = express()
    app.use(express.static(dir))
    const s = await start(app)
    try {
      const r = await fetch(`${s.base}/a.txt`)
      assert.equal(r.status, 200)
      assert.equal(r.headers.get('etag'), etag)
      assert.equal(r.headers.get('last-modified'), date.toUTCString())
      const ranged = await fetch(`${s.base}/a.txt`, { headers: { Range: 'bytes=0-4', 'If-Range': etag } })
      assert.equal(ranged.status, 206)
      assert.equal(await ranged.text(), 'hello')
    } finally {
      await s.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
}
