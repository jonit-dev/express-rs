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
//
// `limits` takes busboy's names (fieldNameSize, fieldSize, fields, fileSize, files, parts) plus fieldsSize (bytes of
// all text fields), headerSize (bytes of part headers, and of anything before the first boundary) and bodySize (the
// whole body). Infinity turns one off.
// A body over a limit stops the read and goes to `next` as a MulterError (`code` LIMIT_*, `field`) with status 413.
// busboy's headerPairs is not offered: the parser takes 32 header lines per part.
const MB = 1024 * 1024
const LIMITS = {
  fieldNameSize: 100,
  fieldSize: MB,
  fieldsSize: 8 * MB, // all text fields together
  fields: 1000,
  fileSize: 1024 * MB,
  files: 100,
  parts: undefined, // fields + files
  headerSize: 80 * 1024,
  bodySize: 2048 * MB,
}
const LIMIT_MESSAGES = {
  LIMIT_PART_COUNT: 'Too many parts',
  LIMIT_FILE_SIZE: 'File too large',
  LIMIT_FILE_COUNT: 'Too many files',
  LIMIT_FIELD_KEY: 'Field name too long',
  LIMIT_FIELD_VALUE: 'Field value too long',
  LIMIT_FIELD_COUNT: 'Too many fields',
  LIMIT_FIELDS_SIZE: 'Fields too large',
  LIMIT_HEADER_SIZE: 'Part headers too long',
  LIMIT_BODY_SIZE: 'Request body too large',
}

function resolveLimits(given) {
  if (given != null && typeof given !== 'object') throw new TypeError('multipart limits must be an object')
  const limits = { ...LIMITS }
  for (const [key, value] of Object.entries(given ?? {})) {
    if (!Object.hasOwn(LIMITS, key)) throw new TypeError(`multipart limits.${key} is not supported`)
    if (value == null) continue // as busboy: undefined keeps the default
    if (typeof value !== 'number' || !(value >= 0)) throw new TypeError(`multipart limits.${key} must be a number >= 0`)
    limits[key] = value
  }
  limits.parts ??= limits.fields + limits.files
  return limits
}

function limitError(reason) {
  const [, code, field] = /^limit (\S+) ?([\s\S]*)$/.exec(reason)
  const err = Object.assign(new Error(LIMIT_MESSAGES[code] ?? code), { name: 'MulterError', code, status: 413 })
  if (field) err.field = field
  return err
}

function multipart(options) {
  const { dest, onFile } = options ?? {}
  const limits = resolveLimits(options?.limits)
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
      limits,
    }
    const sink = onFile && fileSink(onFile)
    req._handle.parseMultipart(
      spec,
      bind((err, out) => {
        if (err) {
          const e = err.message.startsWith('limit ')
            ? limitError(err.message)
            : Object.assign(err, { status: err.message.startsWith('multipart:') ? 400 : 500 })
          sink?.abort(e) // the consumer of a half-sent file must not wait for an end that never comes
          return next(e)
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
