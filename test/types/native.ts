// express-rs only: real Express has no opt-in native middleware.
import express from 'express-rs'

const app = express()
app.use(express.rateLimit({ windowMs: 1000, limit: 5 }))
app.use(express.rateLimit({ windowMs: 1000, limit: 5, key: (req) => req.get('x-user') ?? 'anon' }))
app.get('/', express.cache({ ttlMs: 1000, vary: ['accept'] }), (_req, res) => res.send('ok'))
// @ts-expect-error limit is required
express.rateLimit({ windowMs: 1000 })
