// Production focus model: turns the selected run plus the weights in relevance.js into ranked rows,
// a "Fix next" list and an "Already winning" list. Pure functions, no React.
import { BASELINE_LABELS, fmtInt, friendlyName, metricOf, rssOf, speedupVs } from './data.js'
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
      const metric = relevanceOf(w.key).metric
      const read = READ[metric] ?? READ.rps
      return {
        key: w.key,
        name: friendlyName(w),
        run,
        rpsVsExpress: speedupVs(w, 'express'), // the owner gate is always RPS, whatever the row's primary metric
        vals: Object.fromEntries(SIDES.map((s) => [s, read(w[s]) ?? null])),
      }
    }),
  )
}

function equalCoreRow(key, eq, run) {
  if (!eq) return []
  const vals = {
    express: null,
    expressRs: eq.expressRsRpsPerGib,
    fulmine: eq.fulmineRpsPerGib,
    go: eq.goRpsPerGib ?? null,
  }
  return [{ key, run, vals }]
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
  return [{ key: 'memory', run, vals }]
}

function compatRow(run) {
  const c = run?.compat
  if (!c) return []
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
  const all = [run, ...others].filter(Boolean)
  const sum = (s) => all.flatMap((r) => r.workloads ?? []).reduce((n, w) => n + (w[s]?.errors ?? 0), 0)
  const rs = sum('expressRs')
  if (!all.some((r) => (r.workloads ?? []).some((w) => w.expressRs != null))) return []
  const peers = ['express', 'fulmine', 'go'].map((s) => `${BASELINE_LABELS[s]} ${fmtInt(sum(s))}`).join(' · ')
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
  if (!g) return []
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

// ---- Finish one row: attach relevance, ratios and state.
function finish(m) {
  const rel = relevanceOf(m.key)
  const mm = metricOf(rel.metric) ?? metricOf('rps')
  const vals = m.vals
  const state = m.gate ? 'gate' : vals?.expressRs != null ? 'ratio' : 'missing'
  const vs = state === 'ratio' ? Object.fromEntries(PEERS.map((p) => [p, ratioOf(vals, p, mm.high)])) : null
  const belowExpress = m.rpsVsExpress != null && m.rpsVsExpress < 1
  const slowerThanFulmine = vs?.fulmine != null && vs.fulmine < 1
  const badGate = m.gate?.level === 'bad' || belowExpress
  const gap = slowerThanFulmine ? 1 - vs.fulmine : 0
  const priority = rel.weight * (badGate ? GATE_BOOST + gap : gap)
  return {
    ...m,
    rel,
    mm,
    state,
    vs,
    belowExpress,
    badGate,
    loses: badGate || slowerThanFulmine,
    priority,
    label: rel.label ?? m.name ?? m.key,
  }
}

const missing = (key) => finish({ key })

// Plain-number gap to one peer: "0.34x of fulmine RPS" for high metrics, "+34 MiB RSS vs fulmine" for low ones.
export function gapText(r, base) {
  const a = r.vals.expressRs
  const b = r.vals[base]
  if (a == null || b == null) return null
  const name = BASELINE_LABELS[base]
  if (r.mm.high) return `${(a / b).toFixed(2)}x of ${name} ${r.mm.short}`
  const d = a - b
  const num = r.rel.metric === 'p99' ? Math.abs(d).toFixed(1) : Math.round(Math.abs(d))
  return `${d >= 0 ? '+' : '-'}${num} ${r.rel.metric === 'p99' ? 'ms' : 'MiB'} ${r.mm.short} vs ${name}`
}

const byTierThenWeight = (a, b) =>
  a.rel.tier - b.rel.tier || (a.state === 'missing') - (b.state === 'missing') || b.rel.weight - a.rel.weight

export function buildFocus({ run, bridge, tls, compat, alpine, gc }) {
  const shown = [run, bridge, tls].filter(Boolean)
  const raw = [
    ...workloadRows(shown),
    ...equalCoreRow('equal-core', run?.equalCore, run),
    ...equalCoreRow('equal-core-hello', run?.equalCoreHello, run),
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
  const fix = real
    .filter((r) => r.loses && r.priority > 0)
    .sort((a, b) => b.priority - a.priority)
    .slice(0, FIX_MAX)
  const winning = real
    .filter((r) => r.vs?.fulmine >= 1)
    .sort((a, b) => b.rel.weight - a.rel.weight || b.vs.fulmine - a.vs.fulmine)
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
    winning,
    sources,
    counts: {
      leads: winning.length,
      trails: real.filter((r) => r.vs?.fulmine < 1).length,
      gates: real.filter((r) => r.badGate).length,
    },
  }
}
