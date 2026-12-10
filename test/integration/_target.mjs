// Every integration test runs against express-rs, or real express@5.3.0 with TARGET=express.
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
export const isExpress = process.env.TARGET === 'express'
export const express = isExpress ? require('express') : require('../../lib/express.js')

export async function start(app) {
  const server = await new Promise((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', (err) => (err ? reject(err) : resolve(s)))
  })
  const base = `http://127.0.0.1:${server.address().port}`
  return { base, close: () => new Promise((r) => server.close(() => r())) }
}
