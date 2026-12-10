// Stock express@5 on the gate route. Fresh object per request (AGENTS.md rule 3).
import express from 'express'

const app = express()
app.get('/users/:id', (req, res) => {
  const id = Number(req.params.id)
  res.json({ id, name: `user-${id}`, x: req.query.x, at: Date.now() })
})
app.listen(Number(process.env.PORT), '127.0.0.1', () => console.log('ready'))
