// Client half of offload.test.mjs, one process per role so the two never share a thread.
// argv: <base url> hello  -> prints the p99 (ms) of 300 sequential /hello requests on one keep-alive socket.
//       <base url> load   -> downloads brotli /big on 3 sockets until killed.
import http from 'node:http'

const [base, role] = process.argv.slice(2)
const get = (agent, path, headers = {}) =>
  new Promise((resolve, reject) => {
    http
      .get(base + path, { agent, headers }, (res) => {
        res.on('data', () => {})
        res.on('end', () => resolve(res.headers['content-encoding']))
      })
      .on('error', reject)
  })

if (role === 'load') {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 3 })
  const loop = async () => {
    for (;;) await get(agent, '/big', { 'accept-encoding': 'br' })
  }
  await Promise.all([loop(), loop(), loop()])
} else {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
  const times = []
  for (let i = 0; i < 300; i++) {
    const t = process.hrtime.bigint()
    await get(agent, '/hello')
    times.push(Number(process.hrtime.bigint() - t) / 1e6)
  }
  agent.destroy()
  console.log(String(times.sort((a, b) => a - b)[Math.floor(times.length * 0.99)]))
}
