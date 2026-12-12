// RX-54: the first two root layers can share one Rust header block. Validate
// on the JS thread before installing it, including after a late stack edit.
const { tracingChannel } = require('node:diagnostics_channel')
const express = require('express')
const { PreparedHeaders } = require('../index.js')
const { lowerable } = require('./lower')
const { handle: dispatch } = express.Router.prototype
const { enabled, get, set } = express.application
const trace = tracingChannel('express.router.request')
const probe = express.Router()
probe.use(() => {})
const { match, handleRequest } = probe.stack[0]

function intact(layer, fn) {
  return (
    layer.handle === fn &&
    fn.length === 3 &&
    layer.route === undefined &&
    layer.rawPath === '/' &&
    layer.slash === true &&
    layer.match === match &&
    layer.handleRequest === handleRequest
  )
}

// Keep the live tail: next() may run after another middleware adds a route.
// The router only reads length and integer indices, never writes the stack.
function continuation(app, router, stack, offset, removePowered) {
  const tail = Object.create(router)
  tail.stack = new Proxy(
    {},
    {
      get(_, key) {
        return key === 'length' ? stack.length - offset : stack[Number(key) + offset]
      },
    },
  )
  const view = Object.create(app, { router: { value: tail } })
  if (removePowered) view.enabled = (key) => key !== 'x-powered-by' && app.enabled(key)
  return view
}

// These prototype slots are normally absent. An accessor can observe Express
// setting them before or between layers, including the two writes to params.
function customSlots(req, res) {
  return (
    'url' in req ||
    'method' in req ||
    'params' in req ||
    'next' in req ||
    'baseUrl' in req ||
    'originalUrl' in req ||
    '_parsedUrl' in req ||
    'res' in req ||
    Object.hasOwn(res, 'removeHeader') ||
    Object.hasOwn(res, 'setHeader') ||
    Object.hasOwn(res, 'getHeader') ||
    Object.hasOwn(res, '_useHeaderBlock') ||
    Object.hasOwn(res, '_setTrusted') ||
    'req' in res ||
    'locals' in res ||
    '_headerBlock' in res ||
    '_blockDropped' in res
  )
}

function combinedBlock(spec, list, corsFirst) {
  const names = new Map(corsFirst ? [] : spec.block.names)
  const lines = new Map(corsFirst ? [] : spec.block.lines)
  for (const [name, value] of list) {
    const lower = name.toLowerCase()
    if (spec.block.names.has(lower) || typeof value !== 'string') return
    names.set(lower, [name, value])
    lines.set(lower, `${name}:${value}\n`)
  }
  if (corsFirst) {
    for (const [key, entry] of spec.block.names) names.set(key, entry)
    for (const [key, line] of spec.block.lines) lines.set(key, line)
  }
  return { names, lines, prepared: new PreparedHeaders([...lines.values()].join('')) }
}

function compile(app, policies, stats) {
  const router = app.router
  const stack = router.stack
  const [first, second] = stack
  const a = first?.handle
  const b = second?.handle
  const left = policies.get(a)
  const right = policies.get(b)
  const spec = left?.block ? left : right
  const list = left?.cors ?? right?.cors
  // Express yields at the 101st synchronous layer.
  if (stack.length >= 100 || !left || !right) return
  if (!spec?.block || !list || !lowerable(app) || router.handle !== dispatch) return
  if (spec.removed.some((name) => name.toLowerCase() !== 'x-powered-by')) return
  const block = combinedBlock(spec, list, left.cors !== undefined)
  if (!block) return
  const view = continuation(app, router, stack, 2, spec.removed.length > 0)
  const { handle, response, request, settings } = app
  const { setHeader, getHeader, removeHeader, _useHeaderBlock, _setTrusted } = response
  const count = stack.length
  const powered = Object.getOwnPropertyDescriptor(settings, 'x-powered-by')?.value
  const env = Object.getOwnPropertyDescriptor(settings, 'env')?.value
  if (typeof powered !== 'boolean' || typeof env !== 'string') return
  return function pipeline(req, res) {
    if (
      customSlots(request, response) ||
      (req.method.length === 7 && req.method.toUpperCase() === 'OPTIONS') ||
      trace.hasSubscribers ||
      app.handle !== handle ||
      app.get !== get ||
      app.set !== set ||
      app.enabled !== enabled ||
      app.router !== router ||
      router.handle !== dispatch ||
      router.stack !== stack ||
      app.request !== request ||
      app.response !== response ||
      app.settings !== settings ||
      Object.getOwnPropertyDescriptor(settings, 'x-powered-by')?.value !== powered ||
      Object.getOwnPropertyDescriptor(settings, 'env')?.value !== env ||
      res.setHeader !== setHeader ||
      res.removeHeader !== removeHeader ||
      res.getHeader !== getHeader ||
      res._useHeaderBlock !== _useHeaderBlock ||
      res._setTrusted !== _setTrusted ||
      stack.length !== count ||
      stack[0] !== first ||
      stack[1] !== second ||
      !intact(first, a) ||
      !intact(second, b)
    )
      return app(req, res)
    if (stats) stats.skipped += 2
    res._headerBlock = block
    handle.call(view, req, res)
  }
}

module.exports = { compile, intact, combinedBlock }
