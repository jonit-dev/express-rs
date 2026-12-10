import { useEffect, useRef, useState } from 'react'
import { fmtX, speedup } from './data.js'

const H = 320
const M = { l: 44, r: 16, t: 16, b: 52 }
const COLORS = ['var(--s-static)', 'var(--s-json)', 'var(--s-api)', 'var(--s-bridge)']
const KEYS = ['static', 'json', 'api', 'bridge']
const NAMES = { static: 'Static asset', json: 'JSON POST echo', api: 'CORS + gzip + JSON', bridge: 'Bare bridge' }

function useWidth() {
  const ref = useRef(null)
  const [w, setW] = useState(720)
  useEffect(() => {
    const ro = new ResizeObserver(([e]) => setW(Math.max(280, e.contentRect.width)))
    ro.observe(ref.current)
    return () => ro.disconnect()
  }, [])
  return [ref, w]
}

const speedAt = (run, key) => {
  const w = run.workloads.find((x) => x.key === key)
  return w ? speedup(w) : null
}

const lastIndex = (runs, k) => runs.findLastIndex((r) => speedAt(r, k) != null)
const lastValue = (runs, k) => speedAt(runs[lastIndex(runs, k)], k)

function Axes({ x, y, yMax, runs, width }) {
  const ticks = Array.from({ length: yMax + 1 }, (_, i) => i)
  return (
    <g className="axes">
      {ticks.map((t) => (
        <g key={t}>
          <line className={t === 0 ? 'baseline' : 'gridline'} x1={M.l} x2={width - M.r} y1={y(t)} y2={y(t)} />
          <text x={M.l - 8} y={y(t) + 4} textAnchor="end">{`${t}x`}</text>
        </g>
      ))}
      {runs.map((r, i) => (
        <text key={r.recordedAt} x={x(i)} y={H - M.b + 20} textAnchor="middle">
          <tspan>{r.commit}</tspan>
          <tspan x={x(i)} dy="15" className="sub">
            {r.date}
          </tspan>
        </text>
      ))}
    </g>
  )
}

function Series({ k, i, runs, x, y, below }) {
  const pts = runs.map((r, j) => [j, speedAt(r, k)]).filter(([, v]) => v != null)
  const d = pts.map(([j, v], n) => `${n ? 'L' : 'M'}${x(j)},${y(v)}`).join('')
  const [lj, lv] = pts.at(-1)
  return (
    <g className="series" style={{ color: COLORS[i] }}>
      {pts.length > 1 && (
        <path d={d} fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
      )}
      {pts.map(([j, v]) => (
        <circle key={j} cx={x(j)} cy={y(v)} r="4.5" fill="currentColor" stroke="var(--surface)" strokeWidth="2" />
      ))}
      <text className="end-label" x={x(lj) + 10} y={y(lv) + (below ? 19 : 4)}>
        {fmtX(lv)}
      </text>
    </g>
  )
}

function Tip({ run, at, width }) {
  const left = at > width / 2 ? { right: width - at + 12 } : { left: at + 12 }
  return (
    <div className="tip" style={{ ...left, top: M.t }}>
      <p className="tip-head">
        <code>{run.commit}</code> {run.date}
      </p>
      {KEYS.map((k, i) => {
        const v = speedAt(run, k)
        return v == null ? null : (
          <p className="tip-row" key={k}>
            <i className="line-key" style={{ background: COLORS[i] }} />
            <strong>{fmtX(v)}</strong> <span>{NAMES[k]}</span>
          </p>
        )
      })}
      <p className="tip-foot">{run.load != null ? `load ${run.load}/${run.threads}` : 'load n/r'}</p>
    </div>
  )
}

export function HistoryChart({ runs }) {
  const [ref, width] = useWidth()
  const [hover, setHover] = useState(null)
  const yMax = Math.ceil(Math.max(...runs.flatMap((r) => KEYS.map((k) => speedAt(r, k) ?? 0))))
  const x = (i) => M.l + (runs.length === 1 ? 0.5 : 0.08 + (0.84 * i) / (runs.length - 1)) * (width - M.l - M.r)
  const y = (v) => M.t + (1 - v / yMax) * (H - M.t - M.b)
  // An end label that sits within 14px of the one above it (same run) drops below its own dot.
  const ends = KEYS.map((k) => [k, lastIndex(runs, k), y(lastValue(runs, k))]).sort((a, b) => a[2] - b[2])
  const crowded = new Set(
    ends.filter(([, j, py], n) => n > 0 && ends[n - 1][1] === j && py - ends[n - 1][2] < 14).map(([k]) => k),
  )
  const onMove = (e) => {
    const px = e.clientX - e.currentTarget.getBoundingClientRect().left
    setHover(runs.reduce((best, _, i) => (Math.abs(x(i) - px) < Math.abs(x(best) - px) ? i : best), 0))
  }
  return (
    <div className="history" ref={ref}>
      <svg
        width={width}
        height={H}
        role="img"
        aria-label="Speedup versus express per run, by workload"
        onPointerMove={onMove}
        onPointerLeave={() => setHover(null)}
      >
        <rect className="danger-zone" x={M.l} y={y(1)} width={width - M.l - M.r} height={y(0) - y(1)} />
        <Axes x={x} y={y} yMax={yMax} runs={runs} width={width} />
        <line className="floor" x1={M.l} x2={width - M.r} y1={y(1)} y2={y(1)} />
        <text className="floor-label" x={M.l + 6} y={y(1) - 6}>
          1.0x: slower than Express below this line
        </text>
        {hover != null && <line className="crosshair" x1={x(hover)} x2={x(hover)} y1={M.t} y2={H - M.b} />}
        {KEYS.map((k, i) => (
          <Series key={k} k={k} i={i} runs={runs} x={x} y={y} below={crowded.has(k)} />
        ))}
      </svg>
      {hover != null && <Tip run={runs[hover]} at={x(hover)} width={width} />}
      <p className="legend">
        {KEYS.map((k, i) => (
          <span key={k}>
            <i className="line-key" style={{ background: COLORS[i] }} /> {NAMES[k]}
          </span>
        ))}
      </p>
    </div>
  )
}
