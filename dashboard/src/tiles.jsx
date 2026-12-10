import { fmtInt, fmtMs, fmtX, isLoaded, speedup } from './data.js'
import { Meter, Prov, Status } from './parts.jsx'

const Pair = ({ label, a, b }) => (
  <div className="pair">
    <dt>{label}</dt>
    <dd>
      <span className="base">{a}</span> <span className="arrow">→</span> <strong>{b}</strong>
    </dd>
  </div>
)

export function Hero({ run }) {
  const worst = run.workloads.reduce((m, w) => (speedup(w) < speedup(m) ? w : m))
  const x = speedup(worst)
  const ok = x >= 1
  return (
    <article className={`card hero ${ok ? '' : 'card--bad'}`}>
      <p className="eyebrow">Worst-case speedup, hard floor 1.00x</p>
      <p className="hero-value">{fmtX(x)}</p>
      <Status level={ok ? 'ok' : 'bad'}>
        {ok ? 'Never slower than Express' : 'Slower than Express'}: {worst.name}
      </Status>
      <Meter value={x} />
      <dl>
        <Pair label="RPS" a={fmtInt(worst.express.rps)} b={fmtInt(worst.expressRs.rps)} />
        <Pair label="p99" a={fmtMs(worst.express.p99Ms)} b={fmtMs(worst.expressRs.p99Ms)} />
      </dl>
      <Prov run={run} />
    </article>
  )
}

export function SpeedTile({ w, run }) {
  const x = speedup(w)
  const ok = x >= 1
  const { express: e, expressRs: r } = w
  return (
    <article className={`card tile ${ok ? '' : 'card--bad'}`}>
      <h3>{w.name}</h3>
      <p className="value">{fmtX(x)}</p>
      <Status level={ok ? 'ok' : 'bad'}>{ok ? 'faster than Express' : 'slower than Express'}</Status>
      <Meter value={x} />
      <dl>
        <Pair label="RPS" a={fmtInt(e.rps)} b={fmtInt(r.rps)} />
        <Pair label="p99" a={fmtMs(e.p99Ms)} b={fmtMs(r.p99Ms)} />
        <Pair label="errors" a={fmtInt(e.errors)} b={fmtInt(r.errors)} />
      </dl>
      <Prov run={run} />
    </article>
  )
}

export function CompatTile({ run }) {
  const { express: e, expressRs: r } = run.compat
  const pct = (c) => `${((c.passed / c.total) * 100).toFixed(1)}%`
  return (
    <article className="card tile">
      <h3>Express 5.3.0 test suite</h3>
      <p className="value">{pct(r)}</p>
      <Status level={r.passed >= e.passed ? 'ok' : 'bad'}>
        {r.passed >= e.passed ? 'same pass rate as real Express' : 'fewer passes than real Express'}
      </Status>
      <dl>
        <Pair label="passed" a={`${e.passed}/${e.total}`} b={`${r.passed}/${r.total}`} />
      </dl>
      <Prov run={run} />
    </article>
  )
}

export function ErrorsTile({ runs }) {
  const sum = (side) => runs.flatMap((run) => run.workloads).reduce((n, w) => n + (w[side]?.errors ?? 0), 0)
  const [e, r] = [sum('express'), sum('expressRs')]
  return (
    <article className="card tile">
      <h3>Non-2xx responses and socket errors</h3>
      <p className="value">{fmtInt(r)}</p>
      <Status level={r === 0 ? 'ok' : 'bad'}>{r === 0 ? 'clean on express-rs' : 'errors on express-rs'}</Status>
      <dl>
        <Pair label="all shown runs" a={fmtInt(e)} b={fmtInt(r)} />
      </dl>
      <Prov run={runs[0]} />
    </article>
  )
}

export function GcTile({ run }) {
  const g = run.workloads[0].expressRs
  return (
    <article className="card tile">
      <h3>GC pause per 100k requests</h3>
      <p className="value">{g.gcPauseMsPer100k.toFixed(1)} ms</p>
      <Status level="warn">express-rs only, no Express baseline recorded</Status>
      <dl>
        <Pair label="GC events" a="n/r" b={g.gcEventsPer100k.toFixed(1)} />
        <Pair label="RPS" a="n/r" b={fmtInt(g.rps)} />
        <Pair label="p99" a="n/r" b={fmtMs(g.p99Ms)} />
      </dl>
      <Prov run={run} />
    </article>
  )
}

export function RustOnlyTile({ run }) {
  const g = run.workloads[0].expressRs
  return (
    <article className="card tile">
      <h3>Rust-only routes: JS calls</h3>
      <p className="value">{g.jsCalls}</p>
      <Status level="ok">
        {g.gcEventsPer100k} GC events over {fmtInt(g.requests)} requests
      </Status>
      <dl>
        <Pair label="static + preflight" a="needs JS" b="0 JS calls" />
      </dl>
      <Prov run={run} />
    </article>
  )
}

export function MemoryTile({ run }) {
  const w = run.workloads[0]
  const [e, r] = [w.express.rssMb.late, w.expressRs.rssMb.late]
  return (
    <article className="card tile">
      <h3>Resident memory (bare bridge)</h3>
      <p className="value">{r} MB</p>
      <Status level="warn">{(((r - e) / e) * 100).toFixed(0)}% more than Express</Status>
      <dl>
        <Pair label="RSS, last 10 s" a={`${e} MB`} b={`${r} MB`} />
        <Pair label="drift 10-20 s to end" a={`${w.express.rssMb.early}→${e}`} b={`${w.expressRs.rssMb.early}→${r}`} />
      </dl>
      <Prov run={run} />
    </article>
  )
}

export function NotesTile({ runs }) {
  const loaded = runs.filter(isLoaded).length
  return (
    <aside className="card tile notes">
      <h3>How to read this</h3>
      <p>
        Red means express-rs is slower than express@5.3.0 on that workload. That is a hard failure. Grey bars are
        Express, blue bars are express-rs, both measured with the same oha flags on the same machine.
      </p>
      <p>
        {loaded} of {runs.length} runs were taken on a loaded machine (1-minute load at least half the thread count).
        Ratios are indicative, not exact. n/r means the number was not recorded.
      </p>
    </aside>
  )
}
