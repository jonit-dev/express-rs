// Default cookie and combined-log adapters. Unsupported inputs and options
// use the actual npm functions, in place in the Express middleware chain.
const { combinedLine } = require('../index.js')
const parsers = new WeakSet()
const loggers = new WeakMap()
const tokens = [
  'remote-addr',
  'remote-user',
  'date',
  'method',
  'url',
  'http-version',
  'status',
  'res',
  'referrer',
  'user-agent',
]
let defaults
let combined
let formatDate

function unpack(fields, start) {
  // cookie-parser creates a null-prototype object for a missing header.
  if (fields.length === start) return Object.create(null)
  const cookies = {}
  for (let i = start; i < fields.length; i += 2) {
    if (!Object.hasOwn(cookies, fields[i])) cookies[fields[i]] = fields[i + 1]
  }
  return cookies
}

function cookieParser(...args) {
  const fallback = require('cookie-parser')(...args)
  if (args.length) return fallback
  function parse(req, res, next) {
    if (!req._server || req.cookies || req._customHeaders || req._headers !== undefined) return fallback(req, res, next)
    const frame = req._handle.simpleCookies()
    if (frame == null) return fallback(req, res, next)
    req.secret = undefined
    req.cookies = unpack(frame.split('\n'), 1)
    req.signedCookies = Object.create(null)
    const stats = req._server._pipelineStats
    if (stats) stats.cookies = (stats.cookies ?? 0) + 1
    next()
  }
  parsers.add(parse)
  return parse
}

function accessLog(format, options) {
  // A previously loaded Morgan may already have user-defined tokens.
  const loaded = require.cache[require.resolve('morgan')]
  const morgan = require('morgan')
  if (!loaded) {
    defaults = tokens.map((k) => morgan[k])
    combined = morgan.combined
    formatDate = morgan.date
  }
  const fallback = morgan(format, options)
  if (
    !defaults ||
    morgan.combined !== combined ||
    format !== 'combined' ||
    !options ||
    Object.getPrototypeOf(options) !== Object.prototype ||
    Reflect.ownKeys(options).length !== 1
  )
    return fallback
  const stream = Object.getOwnPropertyDescriptor(options, 'stream')?.value
  if (!stream) return fallback
  const intact = () => tokens.every((k, i) => morgan[k] === defaults[i])
  const standard = morgan.compile(morgan.combined)
  function formatLine(t, req, res) {
    if (!req._server || req.method !== 'GET' || req.httpVersion !== '1.1' || req.headers.authorization || !intact())
      return standard(t, req, res)
    const stats = req._server._pipelineStats
    if (stats) stats.logs = (stats.logs ?? 0) + 1
    return combinedLine(
      t['remote-addr'](req, res) || '-',
      t.url(req, res) || '-',
      t.status(req, res) || '-',
      String(t.res(req, res, 'content-length') || '-'),
      t.referrer(req, res) || '-',
      t['user-agent'](req, res) || '-',
    )
  }
  // Morgan still observes finish and close and owns callback ordering.
  const logger = morgan(formatLine, options)
  loggers.set(logger, { stream, intact })
  return logger
}

// Morgan timestamps have second precision. Sample the clock at completion.
let second
let date
function writeLog(stream, fields, status, length) {
  const now = Math.floor(Date.now() / 1000)
  if (now !== second) {
    date = formatDate(undefined, undefined, 'clf')
    second = now
  }
  const [url, prefix, suffix] = fields
  stream.write(`${prefix}${date}] "GET ${url} HTTP/1.1" ${status} ${length}${suffix}\n`)
}

module.exports = { cookieParser, accessLog, parsers, loggers, unpack, writeLog }
