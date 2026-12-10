// Client half of offload.test.mjs, one process per role so the two never share a thread.
// argv: <base url> hello  -> prints the p99 (ms) of 300 sequential /hello requests on one keep-alive socket.
//       <base url> load   -> downloads brotli /big on 3 sockets until killed; prints one line per good download
//                            and exits 1 on any reply that is not a 200 with a non-empty brotli body.
import http from 'node:http'

const [base, role] = process.argv.slice(2)
const get = (agent, path, headers = {}) =>
  new Promise((resolve, reject) => {
    http
      .get(base + path, { agent, headers }, (res) => {
        let bytes = 0
        res.on('data', (d) => {
          bytes += d.length
        })
        res.on('end', () => resolve({ status: res.statusCode, encoding: res.headers['content-encoding'], bytes }))
      })
      .on('error', reject)
  })

if (role === 'load') {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 3 })
  const loop = async () => {
    for (;;) {
      const r = await get(agent, '/big', { 'accept-encoding': 'br' })
      if (r.status !== 200 || r.encoding !== 'br' || r.bytes === 0) {
        console.error(`bad /big reply: ${JSON.stringify(r)}`)
        process.exit(1)
      }
      console.log('big')
    }
  }
  await Promise.all([loop(), loop(), loop()])
} else {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
  const times = []
  for (let i = 0; i < 300; i++) {
    const t = process.hrtime.bigint()
    const r = await get(agent, '/hello')
    if (r.status !== 200) throw new Error(`/hello answered ${r.status}`)
    times.push(Number(process.hrtime.bigint() - t) / 1e6)
  }
  agent.destroy()
  console.log(String(times.sort((a, b) => a - b)[Math.floor(times.length * 0.99)]))
}
