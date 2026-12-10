import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { express, onUv, start } from '../integration/_target.mjs'

const root = fileURLToPath(new URL('./fixtures/public', import.meta.url))

// uv lane: the JS static layer streams the file, and streamed replies are RX-22.
test('AC-5: a JS middleware registered before express.static still runs first', { skip: onUv }, async () => {
  const app = express()
  app.use((req, res, next) => {
    res.set('X-First', 'yes')
    next()
  })
  app.use(express.static(root))
  const s = await start(app)
  try {
    const r = await fetch(`${s.base}/hello.txt`)
    assert.equal(r.status, 200)
    assert.equal(r.headers.get('x-first'), 'yes')
    assert.equal(await r.text(), 'hello static\n')
  } finally {
    await s.close()
  }
})

test('AC-5: a JS middleware that answers first wins over a later static file', async () => {
  const app = express()
  app.use('/hello.txt', (req, res) => res.send('js wins'))
  app.use(express.static(root))
  const s = await start(app)
  try {
    assert.equal(await (await fetch(`${s.base}/hello.txt`)).text(), 'js wins')
  } finally {
    await s.close()
  }
})
