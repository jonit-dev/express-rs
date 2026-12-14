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
  const note = /-pure$/.test(key ?? '') ? ' · closure-free handler (route lowering applies on express-rs)' : ''
  return `unpinned default${note}`
}

// A run is "loaded" when the 1-minute load average was at least half the thread count.
export const isLoaded = (run) => run.load != null && run.threads != null && run.load / run.threads >= 0.5

export const fmtInt = (n) => (n == null ? 'n/r' : Math.round(n).toLocaleString('en-US'))
export const fmtMs = (n) => (n == null ? 'n/r' : `${n.toFixed(1)} ms`)
export const fmtX = (n) => (n == null ? 'n/r' : `${n.toFixed(2)}x`)
export const fmtUs = (n) => (n == null ? 'n/r' : `${n.toFixed(1)} µs`)
export const fmtMb = (n) => (n == null ? 'n/r' : `${Math.round(n).toLocaleString('en-US')} MiB`)
export const shortCpu = (cpu) =>
  cpu ? cpu.replace(/^AMD |^\d+th Gen |Intel\(R\) |\(TM\)| \d+-Core Processor/g, '') : 'cpu n/r'
// The bench host. Ratios compare across hosts; absolute RPS does not.
export const hostOf = (run) => shortCpu(run?.cpu)

// ---- Winners: one "criterion" is one metric on one workload, compared across the targets that have a value.
const METRICS = {
  rps: { title: 'Requests per second', short: 'RPS', hint: 'higher is better', high: true, fmt: fmtInt },
  p99: { title: 'p99 latency', short: 'p99', hint: 'lower is better', high: false, fmt: fmtMs },
  rss: { title: 'Resident memory (RSS)', short: 'RSS', hint: 'lower is better', high: false, fmt: fmtMb },
  gib: { title: 'RPS per GiB RSS', short: 'RPS/GiB', hint: 'higher is better', high: true, fmt: fmtInt },
  cpu: { title: 'CPU per request', short: 'CPU/req', hint: 'lower is better', high: false, fmt: fmtUs },
}
export const METRIC_KEYS = Object.keys(METRICS)
export const metricOf = (id) => METRICS[id]

// Adds win (ties share it) and rank (1 + number of strictly better values) to rows that have a value.
export function rankRows(rows, high) {
  const vals = rows.map((r) => r.value).filter((v) => v != null)
  if (vals.length < 2) return rows.map((r) => ({ ...r, win: false, rank: null }))
  const best = high ? Math.max(...vals) : Math.min(...vals)
  const better = (v, o) => (high ? v > o : v < o)
  return rows.map((r) => ({
    ...r,
    win: r.value === best,
    rank: r.value == null ? null : 1 + vals.filter((v) => better(v, r.value)).length,
  }))
}

const make = (metric, rows) => ({ metric, ...METRICS[metric], rows: rankRows(rows, METRICS[metric].high) })

export function workloadCriteria(w) {
  const present = TARGETS.filter((t) => w[t.key] != null)
  const pick = { cpu: (s) => s.cpuUsPerReq, rps: (s) => s.rps, p99: (s) => s.p99Ms, rss: rssOf }
  return Object.entries(pick)
    .filter(([, f]) => present.some((t) => f(w[t.key]) != null))
    .map(([m, f]) =>
      make(
        m,
        present.map((t) => ({ ...t, value: f(w[t.key]) ?? null })),
      ),
    )
}

export function workerRows(run) {
  return [
    { key: 'equal-core', name: 'json-post', eq: run?.equalCore },
    { key: 'equal-core-hello', name: 'hello', eq: run?.equalCoreHello },
    { key: 'equal-core-validate', name: 'validate-shape', eq: run?.equalCoreValidate },
    { key: 'equal-core-realistic-stack', name: 'realistic-stack', eq: run?.equalCoreStack },
    { key: 'equal-core-stack-opt-in', name: 'stack-opt-in', eq: run?.equalCoreAdapters },
    { key: 'equal-core-stack-snapshot', name: 'stack-snapshot', eq: run?.equalCoreSnapshot },
  ].filter(({ eq }) => eq != null)
}

// Include worker errors and peers without adding worker heaps to ordinary RSS.
export function allTargets(run) {
  const workers = workerRows(run).map(({ eq }) => ({ ...eq, fulmine: eq.fulmineCluster }))
  return [...(run?.workloads ?? []), ...workers]
}

export function equalCoreCriteria(eq) {
  const rows = [
    { key: 'expressRs', bar: 'rs', name: 'express-rs', s: eq.expressRs, gib: eq.expressRsRpsPerGib },
    { key: 'fulmine', bar: 'fulmine', name: `fulmine (${eq.cores}w)`, s: eq.fulmineCluster, gib: eq.fulmineRpsPerGib },
    ...(eq.go ? [{ key: 'go', bar: 'go', name: 'Go net/http', s: eq.go, gib: eq.goRpsPerGib }] : []),
  ].filter((r) => r.s != null)
  const col = (f) => rows.map((r) => ({ ...r, value: f(r) ?? null }))
  return [
    make(
      'cpu',
      col((r) => r.s.cpuUsPerReq),
    ),
    make(
      'rps',
      col((r) => r.s.rps),
    ),
    make(
      'p99',
      col((r) => r.s.p99Ms),
    ),
    make(
      'rss',
      col((r) => r.s.rssMb),
    ),
    make(
      'gib',
      col((r) => r.gib),
    ),
  ]
}

// SSE idle streams: held RSS per target (lower is better).
export function sseCriteria(sse) {
  const rows = sse?.rows ?? {}
  const keys = { express: 'express', expressRs: 'express-rs', fulmine: 'fulmine', go: 'go' }
  const present = TARGETS.filter((t) => rows[keys[t.key]]?.heldRssMb != null)
  return present.length
    ? [
        make(
          'rss',
          present.map((t) => ({ ...t, value: rows[keys[t.key]].heldRssMb })),
        ),
      ]
    : []
}

export const ordinal = (n) => ['', '1st', '2nd', '3rd', '4th'][n]

// wins[targetKey][metric] and wins[targetKey].total over a flat list of criteria.
export function tally(criteria) {
  const wins = Object.fromEntries(TARGETS.map((t) => [t.key, { total: 0 }]))
  for (const c of criteria)
    for (const r of c.rows)
      if (r.win) {
        wins[r.key][c.metric] = (wins[r.key][c.metric] ?? 0) + 1
        wins[r.key].total += 1
      }
  return wins
}
