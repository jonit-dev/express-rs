import { concurrencyLabel, fmtInt, fmtMb, fmtMs, fmtX, friendlyName, rssOf, speedupVs, TARGETS } from './data.js'
import { Prov } from './parts.jsx'

// Horizontal bars sharing one scale across up to 4 targets.
export function BarGroup({ title, hint, rows, fmt }) {
  const max = Math.max(...rows.map((r) => r.value ?? 0), 0)
  return (
    <figure className="barpair">
      <figcaption>
        {title} <span className="hint">{hint}</span>
      </figcaption>
      {rows.map((r) => (
        <div className="bar-row" key={r.key} title={`${r.name}: ${fmt(r.value)}`}>
          <span className="bar-name">{r.name}</span>
          <span className="bar-track">
            {r.value != null && max > 0 && (
              <span className={`bar bar--${r.bar}`} style={{ width: `${(r.value / max) * 100}%` }} />
            )}
          </span>
          <span className="bar-val">{fmt(r.value)}</span>
        </div>
      ))}
    </figure>
  )
}

function CardBadges({ w }) {
  const ve = speedupVs(w, 'express')
  const vf = speedupVs(w, 'fulmine')
  const vg = speedupVs(w, 'go')
  return (
    <div className="badges">
      {ve != null && <span className={`badge ${ve < 1 ? 'badge--bad' : ''}`}>{fmtX(ve)} vs Express</span>}
      {vf != null && <span className="badge badge--fulmine">{fmtX(vf)} vs fulmine</span>}
      {vg != null && <span className="badge badge--go">{fmtX(vg)} vs Go</span>}
    </div>
  )
}

export function WorkloadCard({ w, run }) {
  const present = TARGETS.filter((t) => w[t.key] != null)
  const metricRows = (pick) => present.map((t) => ({ ...t, value: pick(w[t.key]) }))
  const hasP99 = present.some((t) => w[t.key]?.p99Ms != null)
  const hasRss = present.some((t) => rssOf(w[t.key]) != null)
  const staticNote = w.key === 'static-br' || w.key === 'static-gzip'
  return (
    <article className="card compare">
      <header>
        <div>
          <h3>{friendlyName(w)}</h3>
          <p className="card-sub">{concurrencyLabel(w.key)}</p>
        </div>
        <CardBadges w={w} />
      </header>
      <BarGroup title="Requests per second" hint="higher is better" rows={metricRows((s) => s.rps)} fmt={fmtInt} />
      {hasP99 && <BarGroup title="p99 latency" hint="lower is better" rows={metricRows((s) => s.p99Ms)} fmt={fmtMs} />}
      {hasRss && <BarGroup title="Resident memory (RSS)" hint="lower is better" rows={metricRows(rssOf)} fmt={fmtMb} />}
      {staticNote && (
        <p className="caption">
          express-rs uses its built-in mtime-validated encoded static cache; others use standard static + compression.
        </p>
      )}
      <Prov run={run} />
    </article>
  )
}

export function EqualCoreCard({ eq, run }) {
  if (!eq) return null
  const rows = [
    { key: 'expressRs', bar: 'rs', name: 'express-rs', s: eq.expressRs, gib: eq.expressRsRpsPerGib },
    { key: 'fulmine', bar: 'fulmine', name: `fulmine (${eq.cores}w)`, s: eq.fulmineCluster, gib: eq.fulmineRpsPerGib },
    ...(eq.go ? [{ key: 'go', bar: 'go', name: 'Go net/http', s: eq.go, gib: eq.goRpsPerGib }] : []),
  ].filter((r) => r.s != null)
  const vf = eq.fulmineRpsPerGib ? eq.expressRsRpsPerGib / eq.fulmineRpsPerGib : null
  const vg = eq.goRpsPerGib ? eq.expressRsRpsPerGib / eq.goRpsPerGib : null
  return (
    <article className="card compare">
      <header>
        <div>
          <h3>equal-core json-post</h3>
          <p className="card-sub">
            {eq.cores} cores pinned · fulmine cluster={eq.cores}
          </p>
        </div>
        <div className="badges">
          {vf != null && <span className="badge badge--fulmine">{fmtX(vf)} RPS/GiB vs fulmine</span>}
          {vg != null && <span className="badge badge--go">{fmtX(vg)} RPS/GiB vs Go</span>}
        </div>
      </header>
      <BarGroup
        title="RPS per GiB RSS"
        hint="higher is better"
        rows={rows.map((r) => ({ ...r, value: r.gib }))}
        fmt={fmtInt}
      />
      <BarGroup
        title="Requests per second"
        hint="higher is better"
        rows={rows.map((r) => ({ ...r, value: r.s.rps }))}
        fmt={fmtInt}
      />
      <BarGroup
        title="Resident memory (RSS)"
        hint="lower is better"
        rows={rows.map((r) => ({ ...r, value: r.s.rssMb }))}
        fmt={fmtMb}
      />
      <Prov run={run} />
    </article>
  )
}

export const Legend = ({ targets = TARGETS }) => (
  <p className="legend">
    {targets.map((t) => (
      <span key={t.key}>
        <i className={`sw sw--${t.bar}`} /> {t.name}
      </span>
    ))}
  </p>
)
