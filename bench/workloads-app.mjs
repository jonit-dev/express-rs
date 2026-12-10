// One RX-03 workload app. argv: <static|json|api>. TARGET=express uses express@5.3.0 with the
// npm cors and compression packages; otherwise express-rs with its native exports.
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const isExpress = process.env.TARGET === 'express'
const express = require(isExpress ? 'express' : '../lib/express.js')
const cors = isExpress ? require('cors') : express.cors
const compression = isExpress ? require('compression') : express.compression

const items = Array.from({ length: 40 }, (_, i) => ({ id: i, name: `item-${i}`, price: i * 3.5, tags: ['a', 'b'] }))
const app = express()
const workload = process.argv[2]
if (workload === 'static') app.use(express.static(fileURLToPath(new URL('./public', import.meta.url))))
if (workload === 'json') {
  app.use(express.json())
  app.post('/echo', (req, res) => res.json(req.body))
}
if (workload === 'api') {
  app.use(cors())
  app.use(compression())
  app.get('/api/items/:id', (req, res) => res.json({ id: req.params.id, items }))
}
app.listen(Number(process.env.PORT), () => console.log('ready'))
