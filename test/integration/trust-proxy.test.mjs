// RX-11 AC-5: req.ip/ips/protocol/hostname/secure match real express@5 for every trust proxy form.
// The oracle is always real express, run in-process on the same requests, so both targets are checked.

import assert from 'node:assert/strict'
import http from 'node:http'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { express } from './_target.mjs'

const realExpress = createRequire(import.meta.url)('express')

const TRUST = [false, true, 1, 'loopback', ['127.0.0.0/8', '::1', '10.0.0.0/8'], ['10.0.0.0/8']]
const CLIENTS = ['127.0.0.1', '::1', '::ffff:127.0.0.1']
const HEADERS = [
  {},
  { 'x-forwarded-for': '203.0.113.9' },
  { 'x-forwarded-for': '203.0.113.9, 10.0.0.2, 198.51.100.4' },
  { 'x-forwarded-for': '1.1.1.1, 2.2.2.2, 127.0.0.1', 'x-forwarded-proto': 'https', 'x-forwarded-host': 'evil.test' },
  { 'x-forwarded-for': '::ffff:10.0.0.7, 2001:db8::1', 'x-forwarded-proto': 'https, http' },
  { 'x-forwarded-for': 'not-an-ip, 203.0.113.9', 'x-forwarded-proto': 'HTTPS', 'x-forwarded-host': 'a.test, b.test' },
  { 'x-forwarded-for': '', 'x-forwarded-host': 'h.test:8080' },
]

function build(factory, trust) {
  const app = factory()
  app.set('trust proxy', trust)
  app.get('/', (req, res) =>
    res.json({
      ip: req.ip,
      ips: req.ips,
      protocol: req.protocol,
      hostname: req.hostname,
      secure: req.secure,
      peer: [req.socket.remoteAddress, req.socket.remoteFamily],
    }),
  )
  return app
}

function listen(app) {
  return new Promise((resolve, reject) => {
    const s = app.listen(0, '::', (err) => (err ? reject(err) : resolve(s)))
  })
}

function get(port, host, headers) {
  return new Promise((resolve, reject) => {
    http
      .get({ host, port, headers, agent: false }, (res) => {
        let text = ''
        res.on('data', (d) => (text += d))
        res.on('end', () => resolve(JSON.parse(text)))
      })
      .on('error', reject)
  })
}

for (const trust of TRUST) {
  test(`trust proxy ${JSON.stringify(trust)}: req fields equal express`, async () => {
    const subject = await listen(build(express, trust))
    const oracle = await listen(build(realExpress, trust))
    try {
      for (const client of CLIENTS) {
        for (const headers of HEADERS) {
          const want = await get(oracle.address().port, client, headers)
          const got = await get(subject.address().port, client, headers)
          assert.deepEqual(got, want, `client ${client} headers ${JSON.stringify(headers)}`)
        }
      }
    } finally {
      await new Promise((r) => subject.close(r))
      await new Promise((r) => oracle.close(r))
    }
  })
}
