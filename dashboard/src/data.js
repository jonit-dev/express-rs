// Every bench/results/*.json becomes one run. Nothing here is hard-coded: add a file, reload.
const files = import.meta.glob('../../bench/results/*.json', { eager: true, import: 'default' })

export const runs = Object.values(files).sort((a, b) => Date.parse(a.recordedAt) - Date.parse(b.recordedAt))

export const runsOf = (suite) => runs.filter((r) => r.suite === suite)
export const latestOf = (suite) => runsOf(suite).at(-1)

export const speedup = (w) => (w.express && w.expressRs ? w.expressRs.rps / w.express.rps : null)
export const worstSpeedup = (run) => Math.min(...run.workloads.map(speedup).filter((x) => x != null))

// A run is "loaded" when the 1-minute load average was at least half the thread count.
export const isLoaded = (run) => run.load != null && run.threads != null && run.load / run.threads >= 0.5

export const fmtInt = (n) => (n == null ? 'n/r' : Math.round(n).toLocaleString('en-US'))
export const fmtMs = (n) => (n == null ? 'n/r' : `${n.toFixed(1)} ms`)
export const fmtX = (n) => `${n.toFixed(2)}x`
export const shortCpu = (cpu) => (cpu ? cpu.replace(/^AMD |Intel\(R\) |\(TM\)| \d+-Core Processor/g, '') : 'cpu n/r')
