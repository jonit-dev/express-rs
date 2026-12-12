// express-rs only: real Express has no opt-in native middleware.
import express from 'express-rs'

const app = express()
app.use(express.rateLimit({ windowMs: 1000, limit: 5 }))
app.use(express.rateLimit({ windowMs: 1000, limit: 5, key: (req) => req.get('x-user') ?? 'anon' }))
app.get('/', express.cache({ ttlMs: 1000, vary: ['accept'] }), (_req, res) => res.send('ok'))
// @ts-expect-error limit is required
express.rateLimit({ windowMs: 1000 })
app.post('/up', express.multipart({ dest: '/tmp/up' }), (req, res) => {
  const first: string | undefined = req.files?.[0]?.path
  res.send(first ?? '')
})
app.post(
  '/stream',
  express.multipart({
    async onFile(file, stream) {
      stream.resume()
      return { key: file.originalname }
    },
  }),
  (_req, res) => res.end(),
)
// @ts-expect-error dest and onFile are exclusive
express.multipart({ dest: '/tmp', onFile() {} })

app.use(express.cookieParser())
app.use(express.cookieParser(['current', 'previous'], { decode: (value) => value }))
app.use(
  express.accessLog('combined', {
    stream: {
      write(line) {
        line.toLowerCase()
      },
    },
  }),
)
// @ts-expect-error a log stream must implement write
express.accessLog('combined', { stream: {} })
const items = express.snapshot([{ id: 1, name: 'one' }])
app.get('/items', (_req, res) => res.json({ n: items[0].id, items }))
// @ts-expect-error a snapshot is read-only
items.push({ id: 2, name: 'two' })
