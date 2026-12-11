import {
  concurrencyLabel,
  equalCoreCriteria,
  fmtX,
  friendlyName,
  METRIC_KEYS,
  metricOf,
  ordinal,
  speedupVs,
  TARGETS,
  tally,
  workloadCriteria,
} from './data.js'
import { Prov, Status } from './parts.jsx'

// Winner tag: trophy for the best value (ties share it); express-rs also shows its own rank when it loses.
function RankTag({ row }) {
  if (row.win) return <span className="rank rank--win">🏆 BEST</span>
  if (row.key === 'expressRs' && row.rank) return <span className="rank">{ordinal(row.rank)}</span>
  return <span />
}

// Horizontal bars sharing one scale across up to 4 targets. Rows come from rankRows (win, rank).
export function BarGroup({ c }) {
  const max = Math.max(...c.rows.map((r) => r.value ?? 0), 0)
  return (
    <figure className="barpair">
      <figcaption>
        {c.title} <span className="hint">{c.hint}</span>
      </figcaption>
      {c.rows.map((r) => (
        <div className={`bar-row ${r.win ? 'bar-row--win' : ''}`} key={r.key} title={`${r.name}: ${c.fmt(r.value)}`}>
          <span className="bar-name">{r.name}</span>
          <span className="bar-track">
            {r.value != null && max > 0 && (
              <span className={`bar bar--${r.bar}`} style={{ width: `${(r.value / max) * 100}%` }} />
            )}
          </span>
          <span className="bar-val">{c.fmt(r.value)}</span>
          <RankTag row={r} />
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
      {workloadCriteria(w).map((c) => (
        <BarGroup key={c.metric} c={c} />
      ))}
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
      {equalCoreCriteria(eq).map((c) => (
        <BarGroup key={c.metric} c={c} />
      ))}
      <Prov run={run} />
    </article>
  )
}

// Who wins each criterion, how many each target wins, and the owner gate (express-rs vs express >= 1.00x).
export function Scoreboard({ criteria, gate }) {
  const wins = tally(criteria)
  const cols = METRIC_KEYS.filter((m) => criteria.some((c) => c.metric === m))
  const rows = TARGETS.filter((t) => criteria.some((c) => c.rows.some((r) => r.key === t.key))).sort(
    (a, b) => wins[b.key].total - wins[a.key].total,
  )
  const top = (m) => Math.max(...rows.map((t) => wins[t.key][m] ?? 0))
  const fails = gate.filter((g) => g.x < 1)
  return (
    <div className="card scoreboard">
      <div className="score-chips">
        {rows.map((t) => (
          <span key={t.key} className={`score-chip ${wins[t.key].total === top('total') ? 'is-top' : ''}`}>
            <i className={`sw sw--${t.bar}`} />
            {t.short} <b>{wins[t.key].total}</b>
            {wins[t.key].total === top('total') && ' 🏆'}
          </span>
        ))}
        <span className="score-of">of {criteria.length} criteria (ties count for each winner)</span>
      </div>
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th>Wins by metric</th>
              {cols.map((m) => (
                <th key={m}>
                  {metricOf(m).short} <span className="hint">{metricOf(m).high ? 'high' : 'low'}</span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((t) => (
              <tr key={t.key}>
                <td>
                  <i className={`sw sw--${t.bar}`} /> {t.name}
                </td>
                {cols.map((m) => {
                  const n = wins[t.key][m] ?? 0
                  const of = criteria.filter((c) => c.metric === m).length
                  return (
                    <td key={m} className={n > 0 && n === top(m) ? 'score-top' : ''}>
                      {n}/{of}
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Status level={fails.length ? 'bad' : 'ok'}>
        Owner gate, express-rs vs express at least 1.00x: {gate.length - fails.length}/{gate.length} pass
        {fails.length ? ` · below 1.00x: ${fails.map((g) => `${g.name} ${fmtX(g.x)}`).join(', ')}` : ''}
      </Status>
    </div>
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
