// Top self-time list (idle excluded) from a V8 .cpuprofile. Usage: node bench/profile-top.mjs <file.cpuprofile> [rows=25]
import { readFileSync } from 'node:fs'

const [file, rows = '25'] = process.argv.slice(2)
const profile = JSON.parse(readFileSync(file, 'utf8'))
const byId = new Map(profile.nodes.map((n) => [n.id, n]))
const selfUs = new Map()
for (const [i, id] of profile.samples.entries()) selfUs.set(id, (selfUs.get(id) ?? 0) + profile.timeDeltas[i])

const byFn = new Map()
for (const [id, us] of selfUs) {
  if (byId.get(id).callFrame.functionName === '(idle)') continue
  const { functionName, url, lineNumber } = byId.get(id).callFrame
  const key = `${functionName || '(anonymous)'} ${url.replace(/^.*\/(?=(?:lib|node_modules)\/)/, '')}:${lineNumber + 1}`
  byFn.set(key, (byFn.get(key) ?? 0) + us)
}
const total = [...byFn.values()].reduce((a, b) => a + b, 0)
for (const [key, us] of [...byFn].sort((a, b) => b[1] - a[1]).slice(0, Number(rows))) {
  console.log(`${((us / total) * 100).toFixed(1).padStart(5)}%  ${(us / 1000).toFixed(0).padStart(6)} ms  ${key}`)
}
