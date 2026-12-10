// Every integration test runs against express-rs, or real express@5.3.0 with TARGET=express.
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
export const isExpress = process.env.TARGET === 'express'
// LANE=uv serves every app on the RX-21 libuv lane (a test-only switch on the app; RX-22 makes it the default).
const rs = require('../../lib/express.js')
export const onUv = process.env.LANE === 'uv'
export const express = isExpress
  ? require('express')
  : onUv
    ? Object.assign(() => Object.assign(rs(), { [Symbol.for('express-rs.uvLane')]: true }), rs)
    : rs

export async function start(app) {
  const server = await new Promise((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', (err) => (err ? reject(err) : resolve(s)))
  })
  const base = `http://127.0.0.1:${server.address().port}`
  return { base, close: () => new Promise((r) => server.close(() => r())) }
}
