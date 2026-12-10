// RX-13 AC-2: every benchmark route answers correctly on express, express-rs and fulmine: input parsed,
// fresh body per request, json-post rejects an invalid body with 400. Boots the real bench/workloads-app.mjs.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import net from 'node:net'
import { after, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const app = fileURLToPath(new URL('../../bench/workloads-app.mjs', import.meta.url))
const children = new Set()
after(() => {
  for (const c of children) c.kill()
})

async function freePort() {
  const s = net.createServer()
  await new Promise((r) => s.listen(0, '127.0.0.1', r))
  const { port } = s.address()
  await new Promise((r) => s.close(r))
  return port
}

async function boot(target, workload) {
  const port = await freePort()
  const child = spawn(process.execPath, [app, workload], {
    env: { ...process.env, TARGET: target, PORT: String(port) },
  })
  children.add(child)
  let out = ''
  child.stderr.on('data', (d) => {
    out += d
  })
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => d.toString().includes('ready') && resolve())
    child.on('exit', () => reject(new Error(`${target} ${workload} exited: ${out}`)))
  })
  return { base: `http://127.0.0.1:${port}`, stop: () => child.kill() }
}

const json = async (r) => ({ status: r.status, body: await r.json() })
const post = (base, body, headers = {}) =>
  fetch(`${base}/orders`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body })

for (const target of ['express', 'express-rs', 'fulmine']) {
  describe(target, () => {
    test('hello: parses :id and ?q, fresh body per request', async () => {
      const s = await boot(target, 'hello')
      const a = await json(await fetch(`${s.base}/users/42?q=x`))
      const b = await json(await fetch(`${s.base}/users/43?q=y`))
      s.stop()
      assert.equal(a.status, 200)
      assert.deepEqual([a.body.id, a.body.q, b.body.id, b.body.q], ['42', 'x', '43', 'y'])
      assert.notEqual(a.body.n, b.body.n)
    })

    test('routes-1000: a late route answers with its own number and param', async () => {
      const s = await boot(target, 'routes-1000')
      const a = await json(await fetch(`${s.base}/r987/42`))
      const b = await json(await fetch(`${s.base}/r987/42`))
      const miss = await fetch(`${s.base}/r1000/1`)
      s.stop()
      assert.deepEqual([a.status, a.body.route, a.body.id], [200, 987, '42'])
      assert.notEqual(a.body.n, b.body.n)
      assert.equal(miss.status, 404)
    })

    test('realistic-stack: helmet, cors, cookie-parser and json all act', async () => {
      const s = await boot(target, 'realistic-stack')
      const r = await fetch(`${s.base}/api/items/7`, { headers: { cookie: 'sid=abc', origin: 'https://app.example' } })
      const body = await r.json()
      s.stop()
      assert.equal(r.status, 200)
      assert.equal(body.id, '7')
      assert.equal(body.sid, 'abc')
      assert.ok(r.headers.get('access-control-allow-origin'))
      assert.ok(r.headers.get('x-content-type-options'))
    })

    for (const enc of ['br', 'gzip']) {
      test(`static-br: serves the file ${enc}-compressed`, async () => {
        const s = await boot(target, 'static-br')
        const r = await fetch(`${s.base}/app.css`, { headers: { 'accept-encoding': enc } })
        const text = await r.text() // fetch decodes the body, so a bad br/gzip stream throws here
        s.stop()
        assert.equal(r.status, 200)
        assert.equal(r.headers.get('content-encoding'), enc)
        assert.ok(text.length > 1000 && text.includes('{'))
      })
    }

    test('json-post: parses the body, fresh id, 400 on invalid, cors present', async () => {
      const s = await boot(target, 'json-post')
      const ok = '{"user":{"id":42,"name":"Ada"},"items":[1,2,3]}'
      const a = await post(s.base, ok, { origin: 'https://app.example' })
      const first = await a.json()
      const second = await (await post(s.base, ok)).json()
      const bad = [
        '{"user":{"id":"x","name":"Ada"},"items":[1]}',
        '{"user":{"id":1,"name":""},"items":[1]}',
        '{"user":{"id":1,"name":"Ada"},"items":[]}',
        '{"user":{"id":1,"name":"Ada"},"items":["a"]}',
        '[]',
      ]
      const statuses = await Promise.all(bad.map(async (b) => (await post(s.base, b)).status))
      s.stop()
      assert.equal(a.status, 201)
      assert.deepEqual([first.user, first.total], ['Ada', 6])
      assert.notEqual(first.id, second.id)
      assert.ok(a.headers.get('access-control-allow-origin'))
      assert.deepEqual(statuses, [400, 400, 400, 400, 400])
    })
  })
}
