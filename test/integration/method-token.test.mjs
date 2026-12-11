// audit express-drift-4: Node (llhttp) answers 400 to a method that is not an upper-case token; so does express-rs.
// The lower-case methods of RFC 9110 are case-sensitive: "post" is not "POST".
import assert from 'node:assert/strict'
import net from 'node:net'
import { test } from 'node:test'
import { express, start } from './_target.mjs'

function rawStatus(base, method) {
  const { hostname, port } = new URL(base)
  return new Promise((resolve, reject) => {
    const sock = net.connect(Number(port), hostname, () =>
      sock.write(`${method} /x HTTP/1.1\r\nHost: h\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`),
    )
    let data = ''
    sock.on('data', (d) => (data += d))
    sock.on('close', () => resolve(Number(data.split(' ')[1]) || 0))
    sock.on('error', reject)
  })
}

test('lower-case, non-token and unknown request methods get 400, upper-case ones route', async () => {
  const app = express()
  app.all('/x', (req, res) => res.send(`ran ${req.method}`))
  const s = await start(app)
  try {
    assert.equal(await rawStatus(s.base, 'POST'), 200)
    for (const method of ['FOO', 'post', 'Post', 'get', 'GeT', 'PO(ST', 'PO@ST']) {
      assert.equal(await rawStatus(s.base, method), 400, `method ${method}`)
    }
  } finally {
    await s.close()
  }
})
