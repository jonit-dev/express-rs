// TLS benchmark target server for bench/tls.sh. Env: PORT, TARGET (express | express-rs | fulmine), PROTO (h1 | h2; fulmine has h1 only: uWebSockets.js has no HTTP/2),
// TLS_CERT, TLS_KEY, EXPRESS_RS_DIR.
import fs from 'node:fs'
import http2 from 'node:http2'
import https from 'node:https'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const target = process.env.TARGET ?? 'express-rs'
const proto = process.env.PROTO ?? 'h2'
const port = Number(process.env.PORT ?? 3928)
const rsDir = process.env.EXPRESS_RS_DIR ?? fileURLToPath(new URL('..', import.meta.url))
const express = require({ express: 'express', fulmine: 'fulmine.js', 'express-rs': `${rsDir}/lib/express.js` }[target])
const tls = { key: fs.readFileSync(process.env.TLS_KEY), cert: fs.readFileSync(process.env.TLS_CERT) }

const app =
  target === 'fulmine'
    ? express({ uwsOptions: { key_file_name: process.env.TLS_KEY, cert_file_name: process.env.TLS_CERT } })
    : express()
if (target === 'express' && proto === 'h2') {
  const own = (p) => Object.create(p, { app: { configurable: true, enumerable: true, writable: true, value: app } })
  app.request = own(
    Object.create(http2.Http2ServerRequest.prototype, Object.getOwnPropertyDescriptors(express.request)),
  )
  app.response = own(
    Object.create(http2.Http2ServerResponse.prototype, Object.getOwnPropertyDescriptors(express.response)),
  )
}

let hits = 0
app.get('/users/:id', (req, res) => res.json({ id: req.params.id, q: req.query.q, n: ++hits }))

if (target === 'fulmine') {
  app.listen(port, '127.0.0.1', () => console.log('ready'))
} else if (target === 'express-rs') {
  app.listen({ port, host: '127.0.0.1', tls }, () => console.log('ready'))
} else if (proto === 'h2') {
  http2.createSecureServer(tls, app).listen(port, '127.0.0.1', () => console.log('ready'))
} else {
  https.createServer(tls, app).listen(port, '127.0.0.1', () => console.log('ready'))
}
