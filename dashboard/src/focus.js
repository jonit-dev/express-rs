// Production focus model: turns the selected run plus the weights in relevance.js into ranked rows,
// a "Fix next" list and an "Already winning" list. Pure functions, no React.
import { allTargets, BASELINE_LABELS, fmtInt, friendlyName, metricOf, rssOf, speedupVs, workerRows } from './data.js'
import { RELEVANCE, relevanceOf } from './relevance.js'

const SIDES = ['express', 'expressRs', 'fulmine', 'go']
export const PEERS = ['express', 'fulmine', 'go']
const READ = { rps: (s) => s?.rps, p99: (s) => s?.p99Ms, rss: rssOf }
const FIX_MAX = 5
// A gate failure (below Express, errors, failing compat) outranks every speed gap.
const GATE_BOOST = 10

const median = (xs) => {
  const v = xs.filter((x) => x != null).sort((a, b) => a - b)
  if (!v.length) return null
  const mid = Math.floor(v.length / 2)
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2
}

// Ratio where above 1 means express-rs is better, whatever the direction of the metric.
export function ratioOf(vals, base, high) {
  const a = vals?.expressRs
  const b = vals?.[base]
  return a > 0 && b > 0 ? (high ? a / b : b / a) : null
}

// ---- Collectors: each returns { key, run, vals } (a ratio row) or { key, run, gate } (a gate row).
function workloadRows(runs) {
  return runs.flatMap((run) =>
    (run?.workloads ?? []).map((w) => {
      const rel = relevanceOf(w.key)
      const valsOf = (metric) => Object.fromEntries(SIDES.map((s) => [s, (READ[metric] ?? READ.rps)(w[s]) ?? null]))
      return {
        key: w.key,
        name: friendlyName(w),
        run,
        rpsVsExpress: speedupVs(w, 'express'), // the owner gate is always RPS, whatever the row's primary metric
        vals: valsOf(rel.metric),
        alsoVals: rel.also ? valsOf(rel.also) : null,
      }
    }),
  )
}

function equalCoreRow({ key, name, eq }, run) {
  const vals = {
    express: null,
    expressRs: eq.expressRsRpsPerGib,
    fulmine: eq.fulmineRpsPerGib,
    go: eq.goRpsPerGib ?? null,
  }
  const alsoVals = { express: null, expressRs: eq.expressRs?.rps, fulmine: eq.fulmineCluster?.rps, go: eq.go?.rps }
  return { key, run, vals, alsoVals, label: `equal-core ${name} (${eq.cores} cores)` }
}

function sseRow(run) {
  const rows = run?.sse?.rows
  if (!rows) return []
  const held = (k) => rows[k]?.heldRssMb ?? null
  const vals = { express: held('express'), expressRs: held('express-rs'), fulmine: held('fulmine'), go: held('go') }
  return [{ key: 'sse-10k', run, vals }]
}

// Resident memory: the median RSS of each target over the throughput rows of the run.
function memoryRow(run) {
  const ws = run?.workloads ?? []
  if (!ws.length) return []
  const vals = Object.fromEntries(SIDES.map((s) => [s, median(ws.map((w) => rssOf(w[s])))]))
  const scope = ws.length === 1 ? ws[0].key : `median of ${ws.length} workloads`
  return [{ key: 'memory', run, vals, label: `${RELEVANCE.memory.label} (${scope})` }]
}

function compatRow(run) {
  const c = run?.compat
  if (!c?.expressRs || !c.express) return []
  const ok = c.expressRs.passed >= c.express.passed
  const pct = ((c.expressRs.passed / c.expressRs.total) * 100).toFixed(1)
  const text = `${c.expressRs.passed}/${c.expressRs.total} (${pct}%)`
  return [
    {
      key: 'compat',
      run,
      gate: {
        level: ok ? 'ok' : 'bad',
        text,
        note: ok ? 'same pass rate as real Express' : 'fewer passes than real Express',
      },
    },
  ]
}

function errorsRow(run, others) {
  const all = [run, ...others].flatMap(allTargets)
  const sum = (s) => all.reduce((n, w) => n + (w[s]?.errors ?? 0), 0)
  const ran = (s) => all.some((w) => w[s] != null)
  if (!ran('expressRs')) return []
  const rs = sum('expressRs')
  const peers = ['express', 'fulmine', 'go']
    .map((s) => `${BASELINE_LABELS[s]} ${ran(s) ? fmtInt(sum(s)) : 'not run'}`)
    .join(' · ')
  return [{ key: 'errors', run, gate: { level: rs === 0 ? 'ok' : 'bad', text: `${fmtInt(rs)} errors`, note: peers } }]
}

function alpineRow(run) {
  if (!run) return []
  return [
    {
      key: 'alpine-install',
      run,
      gate: { level: run.pass ? 'ok' : 'bad', text: run.pass ? 'installs and starts' : 'fails', note: run.image },
    },
  ]
}

function gcRow(run) {
  const g = run?.workloads?.[0]?.expressRs
  if (g?.gcPauseMsPer100k == null) return []
  return [
    {
      key: 'gc',
      run,
      gate: {
        level: 'warn',
        text: `${g.gcPauseMsPer100k.toFixed(1)} ms per 100k`,
        note: 'express-rs only, no peer recorded',
      },
    },
  ]
}

export const fulmineTarget = (metric) => (metric === 'rps' ? 2 : 1)

function shortfall(ratio, metric) {
  return ratio == null ? 0 : Math.max(0, 1 - ratio / fulmineTarget(metric))
}

// ---- Finish one row: attach relevance, ratios and state.
function finish(m) {
  const rel = relevanceOf(m.key)
  const mm = metricOf(rel.metric) ?? metricOf('rps')
  const vals = m.vals
  const state = m.gate ? 'gate' : vals?.expressRs != null ? 'ratio' : 'missing'
  const ratios = (v, high) => Object.fromEntries(PEERS.map((p) => [p, ratioOf(v, p, high)]))
  const vs = state === 'ratio' ? ratios(vals, mm.high) : null
  // A row can carry a second metric (realistic-stack: RPS first, p99 second). The worse gap sets the priority.
  const alsoMm = state === 'ratio' && rel.also ? metricOf(rel.also) : null
  const vsAlso = alsoMm && m.alsoVals ? ratios(m.alsoVals, alsoMm.high) : null
  const belowExpress = m.rpsVsExpress != null && m.rpsVsExpress < 1
  const gap = Math.max(shortfall(vs?.fulmine, rel.metric), shortfall(vsAlso?.fulmine, rel.also))
  const belowTarget = gap > 0
  const badGate = m.gate?.level === 'bad' || belowExpress
  const priority = rel.weight * (badGate ? GATE_BOOST + gap : gap)
  return {
    ...m,
    rel,
    mm,
    alsoMm,
    vsAlso,
    state,
    vs,
    belowTarget,
    belowExpress,
    badGate,
    loses: badGate || belowTarget,
    priority,
    label: m.label ?? rel.label ?? m.name ?? m.key,
  }
}

const missing = (key) => finish({ key })

// Plain-number gap to one peer: "0.34x of fulmine RPS" for high metrics, "+34 MiB RSS vs fulmine" for low ones.
// also = true reads the row's second metric.
export function gapText(r, base, also = false) {
  const vals = also ? r.alsoVals : r.vals
  const mm = also ? r.alsoMm : r.mm
  const metric = also ? r.rel.also : r.rel.metric
  const a = vals?.expressRs
  const b = vals?.[base]
  if (a == null || b == null) return null
  const name = BASELINE_LABELS[base]
  if (mm.high) return `${(a / b).toFixed(2)}x of ${name} ${mm.short}`
  const d = a - b
  const num = metric === 'p99' ? Math.abs(d).toFixed(1) : Math.round(Math.abs(d))
  return `${d >= 0 ? '+' : '-'}${num} ${metric === 'p99' ? 'ms' : 'MiB'} ${mm.short} vs ${name}`
}

const byTierThenWeight = (a, b) =>
  a.rel.tier - b.rel.tier || (a.state === 'missing') - (b.state === 'missing') || b.rel.weight - a.rel.weight

export function buildFocus({ run, bridge, tls, compat, alpine, gc }) {
  const shown = [run, bridge, tls].filter(Boolean)
  const raw = [
    ...workloadRows(shown),
    ...workerRows(run).map((row) => equalCoreRow(row, run)),
    ...sseRow(run),
    ...memoryRow(run),
    ...compatRow(compat),
    ...errorsRow(run, [bridge, tls]),
    ...alpineRow(alpine),
    ...gcRow(gc),
  ]
  const have = new Set(raw.map((m) => m.key))
  const rows = [
    ...raw.map(finish),
    ...Object.keys(RELEVANCE)
      .filter((k) => !have.has(k))
      .map(missing),
  ].sort(byTierThenWeight)
  const real = rows.filter((r) => r.rel.tier <= 2 && r.state !== 'missing')
  // A tier 3 row only enters Fix next when it fails the Express gate: the owner gate holds for every row.
  const losers = rows
    .filter((r) => r.state !== 'missing' && (r.rel.tier <= 2 ? r.loses : r.badGate) && r.priority > 0)
    .sort((a, b) => b.priority - a.priority)
  const fix = losers.slice(0, FIX_MAX)
  const winning = real
    .filter((r) => r.vs?.fulmine >= 1 && !r.belowTarget && !r.badGate)
    .sort((a, b) => b.rel.weight - a.rel.weight || b.vs.fulmine - a.vs.fulmine)
  // Tier 3 wins are real numbers but not production proof: list them apart, biggest first.
  const synthWins = rows
    .filter((r) => r.rel.tier === 3 && r.vs?.fulmine >= 1 && !r.loses)
    .sort((a, b) => b.vs.fulmine - a.vs.fulmine)
  const sources = [
    ['workloads', run],
    ['tls', tls],
    ['bridge', bridge],
    ['compat', compat],
    ['alpine', alpine],
    ['gc', gc],
  ].filter(([, r]) => r)
  return {
    rows,
    fix,
    fixMore: losers.slice(FIX_MAX),
    winning,
    synthWins,
    sources,
    counts: {
      leads: winning.length,
      trails: real.filter((r) => r.belowTarget).length,
      gates: rows.filter((r) => r.badGate).length,
    },
  }
}
