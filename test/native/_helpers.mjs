import net from 'node:net'

// Raw HTTP/1.1 GET that keeps the path byte-for-byte (fetch would normalize ../).
// No half-close: like Node (httpAllowHalfOpen=false), hyper treats a client FIN as an abort.
export function rawGet(base, path, headers = {}) {
  const { hostname, port } = new URL(base)
  const extra = Object.entries(headers)
    .map(([k, v]) => `${k}: ${v}\r\n`)
    .join('')
  return new Promise((resolve, reject) => {
    const sock = net.connect(Number(port), hostname, () =>
      sock.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n${extra}\r\n`),
    )
    let data = ''
    sock.on('data', (d) => (data += d))
    sock.on('end', () => resolve({ status: Number(data.split(' ')[1]), text: data }))
    sock.on('error', reject)
  })
}
