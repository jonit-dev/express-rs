// Same route on the RX-01 bridge. Fresh object per request (AGENTS.md rule 3).
import { createRequire } from 'node:module'

const { createServer } = createRequire(import.meta.url)('../lib/bridge.js')
const app = createServer()
app.route('GET', '/users/:id', (req, res) => {
  const id = Number(req.params.id)
  res.json({ id, name: `user-${id}`, x: req.query.x, at: Date.now() })
})
app.listen(Number(process.env.PORT), '127.0.0.1')
console.log('ready')
