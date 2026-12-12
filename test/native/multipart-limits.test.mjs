import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { express, isExpress, start } from '../integration/_target.mjs'

// Limits and hostile input for express.multipart (audit native-mw-1 / napi-unsafe-4). express-rs API: real Express has no
// such factory, so the file is skipped on TARGET=express (the error shape follows multer's MulterError: name, code, field).
const opts = { skip: isExpress }
const KB = 1024
const MB = 1024 * KB
const CT = 'multipart/form-data; boundary=XX'
const head = (name, file) =>
  `--XX\r\nContent-Disposition: form-data; name="${name}"${file === undefined ? '' : `; filename="${file}"`}\r\n\r\n`

async function withApp(limits, fn, extra = {}) {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'rx19-limits-'))
  const app = express()
  app.post('/up', express.multipart({ dest, limits, ...extra }), (req, res) =>
    res.json({ body: req.body, files: req.files }),
  )
  app.use((err, req, res, next) =>
    res.status(err.status ?? 500).json({ name: err.name, code: err.code, field: err.field, message: err.message }),
  )
  const s = await start(app)
  try {
    await fn(s, dest)
  } finally {
    await s.close()
    fs.rmSync(dest, { recursive: true, force: true })
  }
}

// POSTs `chunks` (an iterable that may never end) with chunked encoding. Resolves with the first response; the
// writer stops as soon as it arrives or the socket closes. `closed` resolves when the server has closed the socket.
function post(base, chunks, { contentType = CT } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${base}/up`, { method: 'POST', headers: { 'content-type': contentType } })
    let done = false
    let sent = 0
    const closed = new Promise((r) => req.on('close', r))
    // An early 413 may race a write error. Once the socket closes without
    // a response, stop the RSS sampler instead of waiting for a reply forever.
    req.once('close', () => {
      if (!req.res) reject(new Error('upload closed before the server replied'))
    })
    req.on('error', (e) => !done && e.code !== 'EPIPE' && e.code !== 'ECONNRESET' && reject(e))
    req.on('response', (res) => {
      res.on('error', reject)
      const parts = []
      res.on('data', (c) => parts.push(c))
      res.on('end', () => {
        done = true
        const text = Buffer.concat(parts).toString()
        resolve({ status: res.statusCode, text, json: text.startsWith('{') ? JSON.parse(text) : null, sent, closed })
      })
    })
    const it = chunks[Symbol.iterator]()
    const pump = () => {
      for (let n = it.next(); !done && !req.destroyed; n = it.next()) {
        if (n.done) return req.end()
        sent += n.value.length
        if (!req.write(n.value)) return req.once('drain', pump)
      }
    }
    pump()
  })
}

function* repeat(buf, times = Number.POSITIVE_INFINITY) {
  for (let i = 0; i < times; i++) yield buf
}
function* then(first, rest) {
  yield* first
  yield* rest
}

const expectLimit = (r, code, field) => {
  assert.equal(r.status, 413, r.text)
  assert.equal(r.json.name, 'MulterError')
  assert.equal(r.json.code, code)
  if (field !== undefined) assert.equal(r.json.field, field)
}

test(
  'a part larger than limits.fileSize is a 413 LIMIT_FILE_SIZE, the server stops reading, no file is left',
  opts,
  async () => {
    await withApp({ fileSize: 1 * MB }, async (s, dest) => {
      // An endless file part: only a server that stops reading can answer.
      const r = await post(s.base, then([head('doc', 'a.bin')], repeat(Buffer.alloc(64 * KB, 97))))
      expectLimit(r, 'LIMIT_FILE_SIZE', 'doc')
      assert.equal(r.json.message, 'File too large')
      assert.ok(r.sent < 64 * MB, `the client could send ${r.sent} bytes`)
      await Promise.race([r.closed, new Promise((_, no) => setTimeout(() => no(new Error('socket stays open')), 5000))])
      assert.deepEqual(fs.readdirSync(dest), [])
    })
  },
)

test('a file of exactly limits.fileSize is accepted', opts, async () => {
  await withApp({ fileSize: 100 }, async (s, dest) => {
    const ok = await post(s.base, [head('doc', 'a.bin'), 'x'.repeat(100), '\r\n--XX--\r\n'])
    assert.equal(ok.status, 200, ok.text)
    assert.equal(ok.json.files[0].size, 100)
    const over = await post(s.base, [head('doc', 'a.bin'), 'x'.repeat(101), '\r\n--XX--\r\n'])
    expectLimit(over, 'LIMIT_FILE_SIZE', 'doc')
    assert.equal(fs.readdirSync(dest).length, 1, 'only the accepted file stays')
  })
})

test('onFile mode: the same file limit applies and the consumer stream gets the error', opts, async () => {
  let outcome = null
  const onFile = async (file, stream) => {
    try {
      for await (const _ of stream);
      outcome = 'ended'
    } catch (err) {
      outcome = `error: ${err.code}`
    }
  }
  const app = express()
  app.post('/up', express.multipart({ onFile, limits: { fileSize: 1 * KB } }), (req, res) => res.json({}))
  app.use((err, req, res, next) => res.status(err.status ?? 500).json({ code: err.code, name: err.name }))
  const s = await start(app)
  try {
    const r = await post(s.base, then([head('doc', 'a.bin')], repeat(Buffer.alloc(KB, 97))))
    assert.equal(r.status, 413, r.text)
    assert.equal(r.json.code, 'LIMIT_FILE_SIZE')
    for (let i = 0; i < 50 && outcome === null; i++) await new Promise((r) => setTimeout(r, 20))
    assert.equal(outcome, 'error: LIMIT_FILE_SIZE')
  } finally {
    await s.close()
  }
})

test('a body with no boundary at all is cut at the header limit, with flat memory', opts, async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'rx19-rss-'))
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL('fixtures/multipart-server.cjs', import.meta.url)), dest],
    {
      stdio: ['ignore', 'pipe', 'inherit'],
    },
  )
  try {
    const base = `http://127.0.0.1:${await new Promise((r) => child.stdout.once('data', (d) => r(Number(d))))}`
    const rss = async () => (await (await fetch(`${base}/rss`)).json()).rss
    await post(base, repeat(Buffer.alloc(MB, 97), 2)) // warm up
    const before = await rss()
    let peak = before
    const timer = setInterval(
      () =>
        rss().then(
          (n) => (peak = Math.max(peak, n)),
          () => {},
        ),
      10,
    )
    // 192 MiB of 'a' and no boundary: multer keeps every byte in its buffer.
    const r = await post(base, repeat(Buffer.alloc(MB, 97), 192)).finally(() => clearInterval(timer))
    assert.equal(r.status, 413, r.text)
    assert.equal(r.json.code, 'LIMIT_HEADER_SIZE')
    const growth = Math.max(peak, await rss()) - before
    assert.ok(growth < 24 * MB, `RSS grew by ${(growth / MB).toFixed(1)} MiB`)
  } finally {
    child.kill()
    fs.rmSync(dest, { recursive: true, force: true })
  }
})

test('a part header block of 1 MiB is a 413 LIMIT_HEADER_SIZE', opts, async () => {
  await withApp(undefined, async (s) => {
    const r = await post(s.base, [
      `--XX\r\nContent-Disposition: form-data; name="a"\r\nX-Pad: `,
      'p'.repeat(MB),
      '\r\n\r\nv\r\n--XX--\r\n',
    ])
    expectLimit(r, 'LIMIT_HEADER_SIZE')
  })
})

test('a part header that never ends is a 413, not a hang', opts, async () => {
  await withApp(undefined, async (s) => {
    const r = await post(
      s.base,
      then(['--XX\r\nContent-Disposition: form-data; name="a"\r\nX-Pad: '], repeat(Buffer.alloc(64 * KB, 112))),
    )
    expectLimit(r, 'LIMIT_HEADER_SIZE')
  })
})

test('10,000 tiny fields are a 413 LIMIT_FIELD_COUNT by default', opts, async () => {
  await withApp(undefined, async (s) => {
    const field = (i) => `${head(`f${i}`)}v\r\n`
    // Keep the same multipart fields without depending on the platform's writev limit.
    const fields = Array.from({ length: 10_000 }, (_, i) => field(i)).join('')
    const r = await post(s.base, [fields, '--XX--\r\n'])
    expectLimit(r, 'LIMIT_FIELD_COUNT')
  })
})

test(
  'limits.fields, files, parts, fieldNameSize, fieldSize and bodySize each fail with the multer code',
  opts,
  async () => {
    const body = (...segs) => [...segs, '--XX--\r\n']
    const f = (name, v = 'v') => `${head(name)}${v}\r\n`
    const file = (name) => `${head(name, 'a.txt')}data\r\n`
    const cases = [
      [{ fields: 2 }, body(f('a'), f('b'), f('c')), 'LIMIT_FIELD_COUNT'],
      [{ files: 1 }, body(file('a'), file('b')), 'LIMIT_FILE_COUNT'],
      [{ parts: 2 }, body(f('a'), file('b'), f('c')), 'LIMIT_PART_COUNT'],
      [{ fieldNameSize: 3 }, body(f('abcd')), 'LIMIT_FIELD_KEY'],
      [{ fieldSize: 4 }, body(f('a', 'toolong')), 'LIMIT_FIELD_VALUE', 'a'],
      [{ fieldsSize: 10 }, body(f('a', '123456'), f('b', '123456')), 'LIMIT_FIELDS_SIZE'],
      [{ bodySize: 100 }, body(f('a', 'x'.repeat(200))), 'LIMIT_BODY_SIZE'],
    ]
    for (const [limits, chunks, code, field] of cases) {
      await withApp(limits, async (s, dest) => {
        expectLimit(await post(s.base, chunks), code, field)
        assert.deepEqual(fs.readdirSync(dest), [], `${code} leaves no file`)
      })
    }
  },
)

test('large parts back to back do not trip the header budget', opts, async () => {
  await withApp(undefined, async (s) => {
    const file = (i) => then([`${head(`f${i}`, `f${i}.bin`)}`], then(repeat(Buffer.alloc(MB, 97), 8), ['\r\n']))
    const r = await post(s.base, then(then(then(file(0), file(1)), then(file(2), file(3))), ['--XX--\r\n']))
    assert.equal(r.status, 200, r.text)
    assert.deepEqual(
      r.json.files.map((f) => f.size),
      [8 * MB, 8 * MB, 8 * MB, 8 * MB],
    )
  })
})

test('Infinity turns a limit off; undefined keeps the default', opts, async () => {
  await withApp({ headerSize: Number.POSITIVE_INFINITY, fieldNameSize: undefined }, async (s) => {
    const r = await post(s.base, [
      `--XX\r\nContent-Disposition: form-data; name="a"\r\nX-Pad: ${'p'.repeat(100 * KB)}\r\n\r\nv\r\n--XX--\r\n`,
    ])
    assert.equal(r.status, 200, r.text)
    const key = await post(s.base, [`${head('k'.repeat(101))}v\r\n`, '--XX--\r\n'])
    expectLimit(key, 'LIMIT_FIELD_KEY')
  })
})

test('values at the limit pass', opts, async () => {
  await withApp({ fields: 2, fieldNameSize: 3, fieldSize: 4, files: 1, parts: 3 }, async (s) => {
    const r = await post(s.base, [
      `${head('abc')}abcd\r\n`,
      `${head('b')}x\r\n`,
      `${head('c', 'a.txt')}d\r\n`,
      '--XX--\r\n',
    ])
    assert.equal(r.status, 200, r.text)
    assert.deepEqual(r.json.body, { abc: 'abcd', b: 'x' })
  })
})

test('the client file name never reaches the path on disk', opts, async () => {
  await withApp(undefined, async (s, dest) => {
    for (const name of ['../../evil.txt', '..\\..\\evil.txt', '/etc/passwd', 'a/../../b', '.', '..']) {
      const r = await post(s.base, [`${head('f', name)}data\r\n`, '--XX--\r\n'])
      assert.equal(r.status, 200, `${name}: ${r.text}`)
      const [file] = r.json.files
      assert.equal(path.dirname(file.path), dest)
      assert.match(file.filename, /^[0-9a-f]{32}$/)
    }
    assert.equal(fs.readdirSync(dest).length, 6)
    assert.ok(!fs.existsSync(path.join(path.dirname(dest), 'evil.txt')))
  })
})

test('a client that leaves mid-upload leaves no file behind', opts, async () => {
  await withApp(undefined, async (s, dest) => {
    const req = http.request(`${s.base}/up`, { method: 'POST', headers: { 'content-type': CT } })
    req.on('error', () => {})
    req.write(head('big', 'big.bin'))
    req.write(Buffer.alloc(512 * KB, 97))
    const wait = async (ok) => {
      for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 25))
      return ok()
    }
    assert.ok(await wait(() => fs.readdirSync(dest).length === 1), 'the file is being written')
    req.destroy()
    assert.ok(await wait(() => fs.readdirSync(dest).length === 0), `still on disk: ${fs.readdirSync(dest)}`)
  })
})

// Each case answers a clean 400 and the server still serves the next request. `ok` marks bodies a lenient parser may accept.
const MALFORMED = [
  ['no boundary in the content type', 'multipart/form-data', 'x'],
  ['empty boundary', 'multipart/form-data; boundary=', 'x'],
  ['unterminated quoted boundary', 'multipart/form-data; boundary="XX', 'x'],
  ['a 200 byte boundary', `multipart/form-data; boundary=${'b'.repeat(200)}`, `--${'b'.repeat(200)}--\r\n`, true],
  ['empty body', CT, ''],
  ['boundary only', CT, '--XX'],
  ['boundary and CRLF', CT, '--XX\r\n'],
  ['garbage before the boundary, no boundary', CT, 'garbage'.repeat(100)],
  ['headers with no blank line', CT, '--XX\r\nContent-Disposition: form-data; name="a"\r\n'],
  ['a header name with a space', CT, '--XX\r\nBad Header: x\r\n\r\nv\r\n--XX--\r\n'],
  ['a header with no colon', CT, '--XX\r\nnocolon\r\n\r\nv\r\n--XX--\r\n'],
  [
    '40 headers',
    CT,
    `--XX\r\n${Array.from({ length: 40 }, (_, i) => `X-${i}: v`).join('\r\n')}\r\n\r\nv\r\n--XX--\r\n`,
  ],
  [
    'a header with raw 0xff bytes',
    CT,
    Buffer.from('--XX\r\nContent-Disposition: form-data; name="a\xff"\r\n\r\nv\r\n--XX--\r\n', 'latin1'),
    true,
  ],
  ['no name in the disposition', CT, '--XX\r\nContent-Disposition: form-data\r\n\r\nv\r\n--XX--\r\n', true],
  ['no disposition at all', CT, '--XX\r\nX-A: b\r\n\r\nv\r\n--XX--\r\n', true],
  ['data without the closing boundary', CT, `${head('a')}v\r\n--XX`],
  ['a bare LF after the boundary', CT, '--XX\nContent-Disposition: form-data; name="a"\n\nv\n--XX--\n'],
  ['boundary followed by junk', CT, '--XXjunk\r\n\r\n'],
  ['a binary blob', CT, Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 37) & 255))],
  [
    'filename* with a bad encoding',
    CT,
    '--XX\r\nContent-Disposition: form-data; name="a"; filename*=utf-8\'\'%ff%fe\r\n\r\nv\r\n--XX--\r\n',
    true,
  ],
]

test('malformed multipart bodies give a clean 400 and the server keeps serving', opts, async () => {
  await withApp(undefined, async (s, dest) => {
    for (const [what, contentType, body, lenient] of MALFORMED) {
      const r = await post(s.base, [body], { contentType })
      const want = lenient ? [200, 400] : [400]
      assert.ok(want.includes(r.status), `${what}: ${r.status} ${r.text}`)
    }
    const ok = await post(s.base, [`${head('a')}v\r\n`, '--XX--\r\n'])
    assert.equal(ok.status, 200)
    assert.deepEqual(fs.readdirSync(dest), [])
  })
})

test('limits are validated', opts, () => {
  const mk = (limits) => () => express.multipart({ dest: os.tmpdir(), limits })
  assert.throws(mk({ fileSize: -1 }), TypeError)
  assert.throws(mk({ files: 'x' }), TypeError)
  assert.throws(mk({ nope: 1 }), TypeError)
  assert.throws(mk({ headerPairs: 10 }), TypeError)
  assert.throws(mk(5), TypeError)
  mk({ fileSize: Number.POSITIVE_INFINITY, files: 0 })()
})
