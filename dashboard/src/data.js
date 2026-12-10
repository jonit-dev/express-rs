// Every bench/results/*.json becomes one run. Nothing here is hard-coded: add a file, reload.
const files = import.meta.glob('../../bench/results/*.json', { eager: true, import: 'default' })

export const runs = Object.values(files).sort((a, b) => Date.parse(a.recordedAt) - Date.parse(b.recordedAt))

export const runsOf = (suite) => runs.filter((r) => r.suite === suite)
export const latestOf = (suite) => runsOf(suite).at(-1)

export const TARGETS = [
  { key: 'express', bar: 'express', name: 'express@5.3.0', short: 'Express' },
  { key: 'expressRs', bar: 'rs', name: 'express-rs', short: 'express-rs' },
  { key: 'fulmine', bar: 'fulmine', name: 'fulmine.js', short: 'fulmine' },
  { key: 'go', bar: 'go', name: 'Go net/http', short: 'Go' },
]

export const BASELINES = ['express', 'fulmine', 'go']
export const BASELINE_LABELS = { express: 'Express', fulmine: 'fulmine.js', go: 'Go' }

export function speedupVs(w, baseline = 'express') {
  const base = w?.[baseline]?.rps
  const rs = w?.expressRs?.rps
  return base > 0 && rs != null ? rs / base : null
}

export const speedup = (w) => speedupVs(w, 'express')

export function worstSpeedup(run) {
  const vals = (run?.workloads ?? []).map(speedup).filter((x) => x != null)
  return vals.length ? Math.min(...vals) : null
}

export function worstVs(run, baseline) {
  const vals = (run?.workloads ?? []).map((w) => speedupVs(w, baseline)).filter((x) => x != null)
  return vals.length ? Math.min(...vals) : null
}

export function medianVs(run, baseline) {
  const vals = (run?.workloads ?? [])
    .map((w) => speedupVs(w, baseline))
    .filter((x) => x != null)
    .sort((a, b) => a - b)
  if (!vals.length) return null
  const mid = Math.floor(vals.length / 2)
  return vals.length % 2 ? vals[mid] : (vals[mid - 1] + vals[mid]) / 2
}

export function rssOf(side) {
  if (side == null) return null
  if (typeof side.rssMb === 'number') return side.rssMb
  return side.rssMb?.late ?? null
}

const WORKLOAD_NAMES = {
  'tls-h1': 'TLS HTTP/1.1',
  'tls-h2': 'TLS HTTP/2',
}

export const friendlyName = (w) => w.name ?? WORKLOAD_NAMES[w.key] ?? w.key

export function concurrencyLabel(key) {
  const match = /@(\d+)c$/.exec(key ?? '')
  if (match) {
    const n = Number(match[1])
    return n === 1 ? '1 core pinned' : `${n} cores pinned`
  }
  return 'unpinned default'
}

// A run is "loaded" when the 1-minute load average was at least half the thread count.
export const isLoaded = (run) => run.load != null && run.threads != null && run.load / run.threads >= 0.5

export const fmtInt = (n) => (n == null ? 'n/r' : Math.round(n).toLocaleString('en-US'))
export const fmtMs = (n) => (n == null ? 'n/r' : `${n.toFixed(1)} ms`)
export const fmtX = (n) => (n == null ? 'n/r' : `${n.toFixed(2)}x`)
export const fmtMb = (n) => (n == null ? 'n/r' : `${Math.round(n).toLocaleString('en-US')} MiB`)
export const shortCpu = (cpu) => (cpu ? cpu.replace(/^AMD |Intel\(R\) |\(TM\)| \d+-Core Processor/g, '') : 'cpu n/r')
