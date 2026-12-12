// Every integration test runs against express-rs, or real express@5.3.0 with TARGET=express.
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
export const isExpress = process.env.TARGET === 'express'
// Each lane is forced through the internal override (lib/lane.js), so a run never depends on the machine's core count:
// LANE=uv serves every app on the libuv lane, anything else on the Tokio lane. test/integration/lane.test.mjs covers the rule.
const rs = require('../../lib/express.js')
export const onUv = process.env.LANE === 'uv'
const forced = (lane) => Object.assign(() => Object.assign(rs(), { [Symbol.for('express-rs.lane')]: lane }), rs)
export const express = isExpress ? require('express') : forced(onUv ? 'uv' : 'tokio')

// Resolve lazily because loading Morgan before accessLog affects adapter eligibility.
export function hasMiddlewareMetadata() {
  return (
    typeof require('cookie-parser')[Symbol.for('cookie-parser.default.v1')] === 'function' &&
    typeof require('morgan')[Symbol.for('morgan.combined.v1')] === 'function'
  )
}

export async function start(app) {
  const server = await new Promise((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', (err) => (err ? reject(err) : resolve(s)))
  })
  const base = `http://127.0.0.1:${server.address().port}`
  return { server, base, close: () => new Promise((r) => server.close(() => r())) }
}
