import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { express, isExpress, start } from '../integration/_target.mjs'

// express.multipart is an express-rs API: real Express has no such factory.
const opts = { skip: isExpress }
const MB = 1024 * 1024
// multer's disk storage file object, field by field.
const MULTER_FILE_KEYS = [
  'destination',
  'encoding',
  'fieldname',
  'filename',
  'mimetype',
  'originalname',
  'path',
  'size',
]

function makeApp(dest) {
  const app = express()
  app.post('/up', express.multipart({ dest }), (req, res) => res.json({ body: req.body, files: req.files ?? null }))
  app.use((err, req, res, next) => res.status(err.status ?? 500).send(err.message))
  return app
}

async function withServer(fn) {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'rx19-multipart-'))
  const s = await start(makeApp(dest))
  try {
    await fn(s, dest)
  } finally {
    await s.close()
    fs.rmSync(dest, { recursive: true, force: true })
  }
}

test('req.body and req.files have the shape multer gives, and the files are on disk', opts, async () => {
  await withServer(async (s, dest) => {
    const form = new FormData()
    form.append('title', 'hello')
    form.append('tag', 'a')
    form.append('tag', 'b')
    form.append('doc', new Blob(['file one\n'], { type: 'text/plain' }), 'one.txt')
    form.append('pic', new Blob([Buffer.from([1, 2, 3, 4])], { type: 'image/png' }), 'p.png')
    const r = await fetch(`${s.base}/up`, { method: 'POST', body: form })
    assert.equal(r.status, 200)
    const { body, files } = await r.json()
    assert.deepEqual(body, { title: 'hello', tag: ['a', 'b'] })
    assert.equal(files.length, 2)
    for (const f of files) assert.deepEqual(Object.keys(f).sort(), MULTER_FILE_KEYS)
    const [doc, pic] = files
    assert.deepEqual(
      [doc.fieldname, doc.originalname, doc.encoding, doc.mimetype, doc.size, doc.destination],
      ['doc', 'one.txt', '7bit', 'text/plain', 9, dest],
    )
    assert.deepEqual([pic.fieldname, pic.mimetype, pic.size], ['pic', 'image/png', 4])
    assert.equal(doc.filename.length, 32)
    assert.equal(doc.path, path.join(dest, doc.filename))
    assert.equal(fs.readFileSync(doc.path, 'utf8'), 'file one\n')
    assert.deepEqual([...fs.readFileSync(pic.path)], [1, 2, 3, 4])
  })
})

test(
  'a request that is not multipart skips the middleware; a malformed one is a 400 with no files left',
  opts,
  async () => {
    await withServer(async (s, dest) => {
      const plain = await fetch(`${s.base}/up`, {
        method: 'POST',
        body: 'x=1',
        headers: { 'content-type': 'text/plain' },
      })
      assert.deepEqual(await plain.json(), { files: null }) // req.body is undefined, which JSON drops
      const bad = await fetch(`${s.base}/up`, {
        method: 'POST',
        headers: { 'content-type': 'multipart/form-data; boundary=XX' },
        body: '--XX\r\nContent-Disposition: form-data; name="f"; filename="a.bin"\r\n\r\npartial data, no closing boundary',
      })
      assert.equal(bad.status, 400)
      assert.deepEqual(fs.readdirSync(dest), [], 'a failed upload leaves no file behind')
    })
  },
)

test('an empty file input (no file name) is skipped, as multer does', opts, async () => {
  await withServer(async (s, dest) => {
    const r = await fetch(`${s.base}/up`, {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=XX' },
      body: '--XX\r\nContent-Disposition: form-data; name="f"; filename=""\r\nContent-Type: application/octet-stream\r\n\r\n\r\n--XX--\r\n',
    })
    assert.deepEqual(await r.json(), { body: {}, files: [] })
    assert.deepEqual(fs.readdirSync(dest), [])
  })
})

test('options are validated', opts, () => {
  assert.throws(() => express.multipart(), TypeError)
  assert.throws(() => express.multipart({ dest: '' }), TypeError)
  assert.throws(() => express.multipart({ dest: 'x', onFile() {} }), TypeError)
  assert.throws(() => express.multipart({ onFile: 'x' }), TypeError)
})

async function withOnFile(onFile, fn) {
  const app = express()
  app.post('/up', express.multipart({ onFile }), (req, res) => res.json({ body: req.body, files: req.files }))
  app.use((err, req, res, next) => res.status(err.status ?? 500).send(err.message))
  const s = await start(app)
  try {
    await fn(s)
  } finally {
    await s.close()
  }
}

test('onFile gets each file part as a stream and its result joins req.files', opts, async () => {
  const seen = []
  const onFile = async (file, stream) => {
    const chunks = []
    for await (const c of stream) chunks.push(c)
    seen.push({ ...file, text: Buffer.concat(chunks).toString() })
    return { key: `k-${file.fieldname}` }
  }
  await withOnFile(onFile, async (s) => {
    const form = new FormData()
    form.append('title', 'hello')
    form.append('a', new Blob(['first'], { type: 'text/plain' }), 'a.txt')
    form.append('b', new Blob(['second']), 'dir/b.bin')
    const r = await fetch(`${s.base}/up`, { method: 'POST', body: form })
    assert.deepEqual(await r.json(), {
      body: { title: 'hello' },
      files: [
        { fieldname: 'a', originalname: 'a.txt', encoding: '7bit', mimetype: 'text/plain', size: 5, key: 'k-a' },
        {
          fieldname: 'b',
          originalname: 'b.bin',
          encoding: '7bit',
          mimetype: 'application/octet-stream',
          size: 6,
          key: 'k-b',
        },
      ],
    })
    assert.deepEqual(
      seen.map((f) => f.text),
      ['first', 'second'],
    )
  })
})

test('onFile that throws is a 500 and the upload does not hang', opts, async () => {
  await withOnFile(
    () => {
      throw new Error('storage is down')
    },
    async (s) => {
      const form = new FormData()
      form.append('a', new Blob(['first']), 'a.txt')
      const r = await fetch(`${s.base}/up`, { method: 'POST', body: form })
      assert.equal(r.status, 500)
      assert.match(await r.text(), /storage is down/)
    },
  )
})

test('a truncated upload ends the stream onFile is reading, with an error', opts, async () => {
  let outcome = null
  const onFile = async (file, stream) => {
    try {
      for await (const _ of stream);
      outcome = 'ended'
    } catch (err) {
      outcome = `error: ${err.message}`
    }
  }
  await withOnFile(onFile, async (s) => {
    const r = await fetch(`${s.base}/up`, {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=XX' },
      body: '--XX\r\nContent-Disposition: form-data; name="f"; filename="a.bin"\r\n\r\npartial data, no closing boundary',
    })
    assert.equal(r.status, 400)
    for (let i = 0; i < 50 && outcome === null; i++) await new Promise((r) => setTimeout(r, 20))
    assert.match(outcome, /^error: multipart:/)
  })
})

test('a slow onFile consumer still gets every byte', opts, async () => {
  const hash = crypto.createHash('sha256')
  const onFile = async (file, stream) => {
    let n = 0
    for await (const c of stream) {
      hash.update(c)
      if (++n % 64 === 0) await new Promise((r) => setTimeout(r, 1))
    }
  }
  await withOnFile(onFile, async (s) => {
    const r = await upload(s.base, 96 * MB)
    assert.equal(r.status, 200)
    assert.equal(r.json.files[0].size, 96 * MB)
    assert.equal(hash.digest('hex'), r.sha256)
  })
})

// Sends `size` bytes of file data as one multipart part without holding them: one 1 MiB chunk, repeated.
function upload(base, size) {
  const chunk = crypto.randomBytes(MB)
  const hash = crypto.createHash('sha256')
  const head = Buffer.from('--B\r\nContent-Disposition: form-data; name="big"; filename="big.bin"\r\n\r\n')
  const tail = Buffer.from('\r\n--B--\r\n')
  const headers = {
    'content-type': 'multipart/form-data; boundary=B',
    'content-length': head.length + size + tail.length,
  }
  return new Promise((resolve, reject) => {
    const req = http.request(`${base}/up`, { method: 'POST', headers }, (res) => {
      const parts = []
      res.on('data', (c) => parts.push(c))
      res.on('end', () =>
        resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(parts)), sha256: hash.digest('hex') }),
      )
    })
    req.on('error', reject)
    let sent = 0
    const pump = () => {
      while (sent < size) {
        const part = chunk.subarray(0, Math.min(MB, size - sent))
        hash.update(part)
        sent += part.length
        if (!req.write(part)) return req.once('drain', pump)
      }
      req.end(tail)
    }
    req.write(head)
    pump()
  })
}

const sha256File = (file) =>
  new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    fs.createReadStream(file)
      .on('data', (c) => hash.update(c))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', reject)
  })

test('AC-3: a 256 MiB upload is stored with under 64 MiB of RSS growth', opts, async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'rx19-rss-'))
  // The server runs in its own process, so the RSS it reports is the server's alone.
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
    await upload(base, 1 * MB) // warm up the pools
    const before = await rss()
    let peak = before
    const timer = setInterval(
      () =>
        rss().then(
          (n) => (peak = Math.max(peak, n)),
          () => {},
        ),
      25,
    )
    const r = await upload(base, 256 * MB).finally(() => clearInterval(timer))
    assert.equal(r.status, 200)
    const file = r.json.files[0]
    assert.equal(file.size, 256 * MB)
    assert.equal(file.originalname, 'big.bin')
    assert.equal(fs.statSync(file.path).size, 256 * MB)
    assert.equal(await sha256File(file.path), r.sha256, 'the stored bytes are the sent bytes')
    const growth = Math.max(peak, await rss()) - before
    console.log(`# server rss growth during a 256 MiB upload: ${(growth / MB).toFixed(1)} MiB`)
    assert.ok(growth < 64 * MB, `RSS grew by ${(growth / MB).toFixed(1)} MiB`)
  } finally {
    child.kill()
    fs.rmSync(dest, { recursive: true, force: true })
  }
})
