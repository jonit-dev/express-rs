import { fmtX, hostOf, isLoaded } from './data.js'

const Svg = ({ children }) => (
  <svg
    width="14"
    height="14"
    viewBox="0 0 16 16"
    aria-hidden="true"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.2"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    {children}
  </svg>
)

export const Check = () => (
  <Svg>
    <path d="M3 8.5l3.2 3.2L13 4.5" />
  </Svg>
)
export const Cross = () => (
  <Svg>
    <path d="M4 4l8 8M12 4l-8 8" />
  </Svg>
)
export const Warn = () => (
  <Svg>
    <path d="M8 2.5l6 10.5H2z" />
    <path d="M8 6.8v3M8 11.6v.1" />
  </Svg>
)

// State always ships icon + label, never color alone.
export function Status({ level, children }) {
  const Icon = { ok: Check, bad: Cross, warn: Warn }[level]
  return (
    <span className={`status status--${level}`}>
      <Icon />
      {children}
    </span>
  )
}

// Honest provenance: commit, date, machine load and oha flags next to every number.
export function Prov({ run }) {
  const loaded = isLoaded(run)
  return (
    <p className="prov" title={[run.source, run.note].filter(Boolean).join('\n')}>
      <code>
        {run.commit}
        {run.dirty ? '+dirty' : ''}
      </code>
      <span>{run.date}</span>
      {run.cpu && <span>{hostOf(run)}</span>}
      {run.load != null && (
        <span className={loaded ? 'prov-warn' : ''}>
          {loaded && <Warn />}
          load {run.load}/{run.threads}
          {loaded && ' loaded machine'}
        </span>
      )}
      <span>{run.oha ? `oha ${run.oha.flags}` : 'vendored suite'}</span>
    </p>
  )
}

// Meter 0..max with a fixed tick at 1.0x: the fill turns red below it.
export function Meter({ value, max = 7 }) {
  const pct = (x) => `${Math.min(100, (x / max) * 100)}%`
  return (
    <div
      className={`meter ${value < 1 ? 'meter--bad' : ''}`}
      role="img"
      aria-label={`${fmtX(value)} on a scale of 0 to ${max}x, floor 1.0x`}
    >
      <div className="meter-fill" style={{ width: pct(value) }} />
      <div className="meter-floor" style={{ left: pct(1) }} />
    </div>
  )
}
