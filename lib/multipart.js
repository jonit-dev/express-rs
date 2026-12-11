// RX-19 express.multipart(): Rust parses the body and writes each file part to disk (or hands it to onFile).
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { PassThrough } = require('node:stream')
const { once } = require('node:events')
const { bind } = require('./context')

// Streams multipart/form-data parts to `dest` in Rust. `req.body` holds the text fields and `req.files` the stored
// files, as multer's `any()` does with disk storage. A field name sent twice becomes an array; `a[b]` names are not
// expanded. With `onFile(file, stream)`, each file part goes to that function as a Readable and nothing is stored:
// the returned promise may resolve to an object that is merged into the entry of `req.files`.
function multipart(options) {
  const { dest, onFile } = options ?? {}
  if (onFile === undefined) {
    if (typeof dest !== 'string' || dest === '')
      throw new TypeError('multipart needs dest (a directory path) or onFile')
    fs.mkdirSync(dest, { recursive: true })
  } else if (typeof onFile !== 'function' || dest !== undefined) {
    throw new TypeError('multipart takes dest or onFile (a function), not both')
  }
  return function multipart(req, res, next) {
    if (!req.is('multipart/form-data')) return next()
    if (typeof req._handle?.parseMultipart !== 'function') {
      return next(new Error('express.multipart() needs the express-rs server'))
    }
    const spec = {
      dest: dest ?? '',
      prefix: crypto.randomBytes(12).toString('hex'),
      contentType: req.headers['content-type'],
    }
    const sink = onFile && fileSink(onFile)
    req._handle.parseMultipart(
      spec,
      bind((err, out) => {
        if (err) {
          sink?.abort(err) // the consumer of a half-sent file must not wait for an end that never comes
          return next(Object.assign(err, { status: err.message.startsWith('multipart:') ? 400 : 500 }))
        }
        req.body = fieldsOf(out.fields)
        req.files = out.files.map((f, i) => (sink ? sink.entry(f, i) : diskEntry(f, dest)))
        next()
      }),
      sink && bind(sink.event),
    )
  }
}

function diskEntry({ info, filename, size }, dest) {
  return { ...info, destination: dest, filename, path: path.join(dest, filename), size }
}

function fieldsOf(list) {
  const body = Object.create(null)
  for (const { name, value } of list) body[name] = name in body ? [].concat(body[name], value) : value
  return body
}

// Turns Rust's start/data/end events for each file part into a PassThrough handed to `onFile`. Rust waits for
// each event's promise, so a chunk is taken only when the stream has room: a slow consumer slows the upload.
function fileSink(onFile) {
  const extras = []
  let cur = null
  const event = async (err, { kind, info, chunk }) => {
    if (err) throw err
    if (kind === 'start') cur = startFile(onFile, info)
    else if (kind === 'data') await cur.take(chunk)
    else extras.push(await cur.finish())
  }
  return {
    event,
    abort: (err) => cur?.abort(err),
    entry: ({ info, size }, i) => ({ ...info, size, ...extras[i] }),
  }
}

function startFile(onFile, info) {
  const stream = new PassThrough()
  stream.on('error', () => {}) // a consumer that does not listen for it must not crash the process
  const file = { settled: false }
  const user = Promise.resolve().then(() => onFile({ ...info }, stream))
  const settle = () => {
    file.settled = true
  }
  user.then(settle, settle) // also marks a rejection as handled: finish() or the Rust error reports it
  return {
    // Once onFile has returned, nobody reads the stream: drop the rest of the part.
    async take(chunk) {
      if (!file.settled && !stream.write(chunk)) await Promise.race([once(stream, 'drain'), user])
    },
    abort(err) {
      if (!stream.writableEnded) stream.destroy(err)
    },
    async finish() {
      stream.end()
      const extra = await user
      return extra !== null && typeof extra === 'object' ? extra : {}
    },
  }
}

module.exports = multipart
