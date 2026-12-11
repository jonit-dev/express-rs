import { useEffect, useRef, useState } from 'react'
import { BASELINE_LABELS, fmtX, hostOf, speedupVs } from './data.js'

const H = 320
const M = { l: 44, r: 44, t: 16, b: 52 }

const SERIES_ORDER = [
  'hello',
  'routes-1000',
  'hello-pure',
  'routes-pure',
  'realistic-stack',
  'static-br',
  'static-gzip',
  'json-post@1c',
  'json-post@4c',
  'api',
  'dynamic-gzip',
  'dynamic-br',
  'static',
  'json',
  'bridge',
]

const SERIES_META = {
  hello: { name: 'hello', color: 'var(--s-hello)' },
  'routes-1000': { name: 'routes-1000', color: 'var(--s-routes)' },
  'hello-pure': { name: 'hello-pure', color: 'var(--s-hello)' },
  'routes-pure': { name: 'routes-pure', color: 'var(--s-routes)' },
  'realistic-stack': { name: 'realistic-stack', color: 'var(--s-stack)' },
  'static-br': { name: 'static-br', color: 'var(--s-br)' },
  'static-gzip': { name: 'static-gzip', color: 'var(--s-gzip)' },
  'json-post@1c': { name: 'json-post@1c', color: 'var(--s-post1)' },
  'json-post@4c': { name: 'json-post@4c', color: 'var(--s-post4)' },
  api: { name: 'CORS + gzip + JSON', color: 'var(--s-api)' },
  'dynamic-gzip': { name: 'Dynamic gzip (no cache)', color: 'var(--s-gzip)' },
  'dynamic-br': { name: 'Dynamic br (no cache)', color: 'var(--s-br)' },
  static: { name: 'Static asset (legacy)', color: 'var(--s-static)' },
  json: { name: 'JSON POST (legacy)', color: 'var(--s-json)' },
  bridge: { name: 'Bare bridge (legacy)', color: 'var(--s-bridge)' },
}

const FALLBACK_COLORS = ['var(--rs)', 'var(--fulmine)', 'var(--go)', 'var(--s-api)', 'var(--s-json)']
const metaOf = (k, idx) => SERIES_META[k] ?? { name: k, color: FALLBACK_COLORS[idx % FALLBACK_COLORS.length] }

function useWidth() {
  const ref = useRef(null)
  const [w, setW] = useState(720)
  useEffect(() => {
    if (!ref.current) return undefined
    const ro = new ResizeObserver(([e]) => setW(Math.max(280, e.contentRect.width)))
    ro.observe(ref.current)
    return () => ro.disconnect()
  }, [])
  return [ref, w]
}

const speedAt = (run, key, baseline) => {
  const w = run.workloads?.find((x) => x.key === key)
  return w ? speedupVs(w, baseline) : null
}

function collectKeys(runs, baseline) {
  const seen = new Set()
  for (const r of runs) {
    for (const w of r.workloads ?? []) {
      if (speedupVs(w, baseline) != null) seen.add(w.key)
    }
  }
  return [...seen].sort((a, b) => {
    const ia = SERIES_ORDER.indexOf(a)
    const ib = SERIES_ORDER.indexOf(b)
    if (ia !== -1 && ib !== -1) return ia - ib
    if (ia !== -1) return -1
    if (ib !== -1) return 1
    return a.localeCompare(b)
  })
}

function yTicks(yMax) {
  const step = yMax > 12 ? Math.ceil(yMax / 6) : yMax > 8 ? 2 : 1
  const out = []
  for (let t = 0; t <= yMax; t += step) out.push(t)
  if (out.at(-1) !== yMax) out.push(yMax)
  return out
}

function Axes({ x, y, yMax, runs, width }) {
  const ticks = yTicks(yMax)
  const spacing = runs.length > 1 ? (width - M.l - M.r) / (runs.length - 1) : width
  const stride = spacing < 56 ? Math.ceil(56 / Math.max(spacing, 1)) : 1
  return (
    <g className="axes">
      {ticks.map((t) => (
        <g key={t}>
          <line className={t === 0 ? 'baseline' : 'gridline'} x1={M.l} x2={width - M.r} y1={y(t)} y2={y(t)} />
          <text x={M.l - 8} y={y(t) + 4} textAnchor="end">{`${t}x`}</text>
        </g>
      ))}
      {runs.map((r, i) =>
        i % stride === 0 || i === runs.length - 1 ? (
          <text key={r.recordedAt} x={x(i)} y={H - M.b + 20} textAnchor="middle">
            <tspan>{r.commit}</tspan>
            <tspan x={x(i)} dy="15" className="sub">
              {r.date.slice(5)}
            </tspan>
          </text>
        ) : null,
      )}
    </g>
  )
}

// A line between two runs from different hosts is dashed: ratios compare across hosts, but the step may hide a host effect.
function Series({ k, color, runs, baseline, x, y, dy }) {
  const pts = runs.map((r, j) => [j, speedAt(r, k, baseline)]).filter(([, v]) => v != null)
  if (!pts.length) return null
  const [lj, lv] = pts.at(-1)
  return (
    <g className="series" style={{ color }}>
      {pts.slice(1).map(([j, v], n) => {
        const [pj, pv] = pts[n]
        const cross = hostOf(runs[pj]) !== hostOf(runs[j])
        return (
          <path
            key={j}
            d={`M${x(pj)},${y(pv)}L${x(j)},${y(v)}`}
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeDasharray={cross ? '2 5' : undefined}
            opacity={cross ? 0.7 : 1}
          />
        )
      })}
      {pts.map(([j, v]) => (
        <circle key={j} cx={x(j)} cy={y(v)} r="4" fill="currentColor" stroke="var(--surface)" strokeWidth="2" />
      ))}
      <text className="end-label" x={x(lj) + 8} y={y(lv) + dy}>
        {fmtX(lv)}
      </text>
    </g>
  )
}

// A vertical divider where the bench host changes, named after the new host.
function HostBreaks({ runs, x, width }) {
  return runs.map((r, i) => {
    if (i === 0 || hostOf(r) === hostOf(runs[i - 1])) return null
    const at = (x(i - 1) + x(i)) / 2
    const flip = at > width - 150
    return (
      <g key={r.recordedAt} className="host-break">
        <line x1={at} x2={at} y1={M.t} y2={H - 2} />
        <text x={at + (flip ? -6 : 6)} y={H - 2} textAnchor={flip ? 'end' : 'start'}>
          {flip ? `${hostOf(r)} ◂ new host` : `new host ▸ ${hostOf(r)}`}
        </text>
      </g>
    )
  })
}

function Tip({ run, keys, baseline, at, width }) {
  const left = at > width / 2 ? { right: width - at + 12 } : { left: at + 12 }
  return (
    <div className="tip" style={{ ...left, top: M.t }}>
      <p className="tip-head">
        <code>{run.commit}</code> {run.date}
      </p>
      {keys.map((k, i) => {
        const v = speedAt(run, k, baseline)
        if (v == null) return null
        const m = metaOf(k, i)
        return (
          <p className="tip-row" key={k}>
            <i className="line-key" style={{ background: m.color }} />
            <strong>{fmtX(v)}</strong> <span>{m.name}</span>
          </p>
        )
      })}
      <p className="tip-foot">
        {hostOf(run)} · {run.load != null ? `load ${run.load}/${run.threads}` : 'load n/r'}
      </p>
    </div>
  )
}

function computeLabelOffsets(keys, runs, baseline, y) {
  const ends = keys
    .map((k) => {
      const idx = runs.findLastIndex((r) => speedAt(r, k, baseline) != null)
      const val = idx >= 0 ? speedAt(runs[idx], k, baseline) : null
      return [k, idx, val != null ? y(val) : 0]
    })
    .sort((a, b) => a[1] - b[1] || a[2] - b[2])
  const offsets = new Map()
  const prevByRun = new Map()
  for (const [k, idx, py] of ends) {
    const prevY = prevByRun.get(idx)
    const shiftedY = prevY != null && py - prevY < 13 ? prevY + 13 : py
    prevByRun.set(idx, shiftedY)
    offsets.set(k, shiftedY - py + 4)
  }
  return offsets
}

export function HistoryChart({ runs, baseline = 'express' }) {
  const [ref, width] = useWidth()
  const [hover, setHover] = useState(null)
  const activeRuns = runs.filter((r) => r.workloads?.some((w) => speedupVs(w, baseline) != null))
  if (!activeRuns.length) {
    return (
      <div className="history" ref={ref}>
        <p className="empty-state">No recorded runs have a {BASELINE_LABELS[baseline]} baseline yet.</p>
      </div>
    )
  }
  const keys = collectKeys(activeRuns, baseline)
  const yMax = Math.ceil(Math.max(1.5, ...activeRuns.flatMap((r) => keys.map((k) => speedAt(r, k, baseline) ?? 0))))
  const x = (i) =>
    M.l + (activeRuns.length === 1 ? 0.5 : 0.06 + (0.88 * i) / (activeRuns.length - 1)) * (width - M.l - M.r)
  const y = (v) => M.t + (1 - v / yMax) * (H - M.t - M.b)
  const offsets = computeLabelOffsets(keys, activeRuns, baseline, y)
  const onMove = (e) => {
    const px = e.clientX - e.currentTarget.getBoundingClientRect().left
    setHover(activeRuns.reduce((best, _, i) => (Math.abs(x(i) - px) < Math.abs(x(best) - px) ? i : best), 0))
  }
  return (
    <div className="history" ref={ref}>
      <svg
        width={width}
        height={H}
        role="img"
        aria-label={`Speedup versus ${BASELINE_LABELS[baseline]} per run, by workload`}
        onPointerMove={onMove}
        onPointerLeave={() => setHover(null)}
      >
        <rect className="danger-zone" x={M.l} y={y(1)} width={width - M.l - M.r} height={y(0) - y(1)} />
        <Axes x={x} y={y} yMax={yMax} runs={activeRuns} width={width} />
        <HostBreaks runs={activeRuns} x={x} width={width} />
        <line className="floor" x1={M.l} x2={width - M.r} y1={y(1)} y2={y(1)} />
        <text className="floor-label" x={M.l + 6} y={y(1) - 6}>
          1.0x: slower than {BASELINE_LABELS[baseline]} below this line
        </text>
        {hover != null && activeRuns[hover] && (
          <line className="crosshair" x1={x(hover)} x2={x(hover)} y1={M.t} y2={H - M.b} />
        )}
        {keys.map((k, i) => (
          <Series
            key={k}
            k={k}
            color={metaOf(k, i).color}
            runs={activeRuns}
            baseline={baseline}
            x={x}
            y={y}
            dy={offsets.get(k) ?? 4}
          />
        ))}
      </svg>
      {hover != null && activeRuns[hover] && (
        <Tip run={activeRuns[hover]} keys={keys} baseline={baseline} at={x(hover)} width={width} />
      )}
      <p className="legend">
        {keys.map((k, i) => (
          <span key={k}>
            <i className="line-key" style={{ background: metaOf(k, i).color }} /> {metaOf(k, i).name}
          </span>
        ))}
      </p>
    </div>
  )
}
