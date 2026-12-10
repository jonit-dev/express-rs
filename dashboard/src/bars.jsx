import { fmtInt, fmtMs, fmtX, speedup } from './data.js'
import { Prov } from './parts.jsx'

// Two horizontal bars sharing one scale: express (neutral reference) vs express-rs.
function BarPair({ title, hint, a, b, fmt }) {
  const max = Math.max(a ?? 0, b ?? 0)
  const rows = [
    ['express', 'express@5.3.0', a],
    ['rs', 'express-rs', b],
  ]
  return (
    <figure className="barpair">
      <figcaption>
        {title} <span className="hint">{hint}</span>
      </figcaption>
      {rows.map(([key, name, v]) => (
        <div className="bar-row" key={key} title={`${name}: ${fmt(v)}`}>
          <span className="bar-name">{name}</span>
          <span className="bar-track">
            {v != null && <span className={`bar bar--${key}`} style={{ width: `${(v / max) * 100}%` }} />}
          </span>
          <span className="bar-val">{fmt(v)}</span>
        </div>
      ))}
    </figure>
  )
}

export function WorkloadCard({ w, run }) {
  const x = speedup(w)
  const { express: e, expressRs: r } = w
  return (
    <article className="card compare">
      <header>
        <h3>{w.name}</h3>
        <span className={`badge ${x < 1 ? 'badge--bad' : ''}`}>{fmtX(x)}</span>
      </header>
      <BarPair title="Requests per second" hint="higher is better" a={e.rps} b={r.rps} fmt={fmtInt} />
      <BarPair title="p99 latency" hint="lower is better" a={e.p99Ms} b={r.p99Ms} fmt={fmtMs} />
      <Prov run={run} />
    </article>
  )
}

export const Legend = () => (
  <p className="legend">
    <span>
      <i className="sw sw--express" /> express@5.3.0
    </span>
    <span>
      <i className="sw sw--rs" /> express-rs
    </span>
  </p>
)
