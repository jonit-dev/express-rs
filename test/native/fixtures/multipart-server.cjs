// Child process for test/native/multipart.test.mjs: a server whose RSS the test can read on its own.
// argv[2]: dest directory; argv[3]: optional JSON with more multipart options (limits). LANE=uv serves it on the libuv lane.
const express = require('../../../lib/express.js')

const app = express()
if (process.env.LANE === 'uv') Object.assign(app, { [Symbol.for('express-rs.lane')]: 'uv' })
app.post('/up', express.multipart({ dest: process.argv[2], ...JSON.parse(process.argv[3] ?? '{}') }), (req, res) => res.json({ files: req.files }))
app.use((err, req, res, next) => res.status(err.status ?? 500).json({ code: err.code, message: err.message }))
app.get('/rss', (req, res) => res.json({ rss: process.memoryUsage().rss }))
app.listen(0, '127.0.0.1', function () {
  process.stdout.write(`${this.address().port}\n`)
})
