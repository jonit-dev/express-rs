// Shared by bench/workloads.sh and bench/gc.sh: writes one JSON file per run to bench/results/ (read by dashboard/).
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execSync } = require('node:child_process')

const git = (args) => execSync(`git ${args}`, { encoding: 'utf8' }).trim()

function writeResult(suite, source, data) {
  if (process.env.RECORD === '0') return
  const at = new Date()
  const dirty = git('status --porcelain --untracked-files=no') !== ''
  const result = {
    suite,
    date: at.toISOString().slice(0, 10),
    recordedAt: at.toISOString(),
    commit: git('rev-parse --short HEAD'),
    dirty,
    cpu: os.cpus()[0].model,
    threads: os.cpus().length,
    load: Number(os.loadavg()[0].toFixed(1)),
    node: process.version,
    source,
    ...data,
  }
  const dir = path.join(__dirname, 'results')
  fs.mkdirSync(dir, { recursive: true })
  const stamp = result.recordedAt.slice(0, 19).replace(/[-:]/g, '').replace('T', '-')
  const file = path.join(dir, `${stamp}-${suite}-${result.commit}.json`)
  fs.writeFileSync(file, `${JSON.stringify(result, null, 2)}\n`)
  console.error(`wrote ${path.relative(process.cwd(), file)}`)
}

module.exports = { writeResult }
