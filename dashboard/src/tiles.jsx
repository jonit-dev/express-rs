import { WorkloadCard } from './bars.jsx'
import {
  concurrencyLabel,
  fmtInt,
  fmtMb,
  fmtMs,
  fmtX,
  friendlyName,
  isLoaded,
  medianVs,
  ordinal,
  rssOf,
  speedup,
  speedupVs,
  sseCriteria,
  workloadCriteria,
  worstVs,
} from './data.js'
import { Meter, Prov, Status } from './parts.jsx'
import { relevanceOf } from './relevance.js'

const Pair = ({ label, a, b }) => (
  <div className="pair">
    <dt>{label}</dt>
    <dd>
      <span className="base">{a}</span> <span className="arrow">→</span> <strong>{b}</strong>
    </dd>
  </div>
)

const StatRow = ({ label, val, detail, muted }) => (
  <div className="pair">
    <dt>{label}</dt>
    <dd className={muted ? 'base' : ''}>
      {muted ? val : <strong>{val}</strong>}
      {detail && <span className="detail">{detail}</span>}
    </dd>
  </div>
)

// One line per metric: who wins, plus express-rs's own rank when it does not.
function WinnerRows({ criteria }) {
  return criteria.map((c) => {
    const winners = c.rows.filter((r) => r.win)
    const rs = c.rows.find((r) => r.key === 'expressRs')
    return (
      <div className="pair" key={c.metric}>
        <dt>{c.short} best</dt>
        <dd>
          <strong className={winners.some((r) => r.key === 'expressRs') ? 'win-rs' : ''}>
            {winners.length ? `🏆 ${winners.map((r) => r.name).join(' = ')}` : 'n/r'}
          </strong>
          {winners.length > 0 && !rs?.win && rs?.rank && <span className="detail">express-rs {ordinal(rs.rank)}</span>}
        </dd>
      </div>
    )
  })
}

function BaselineSummary({ label, ratio, target }) {
  if (!target) return <StatRow label={label} val="n/r" muted />
  const detail = `${fmtInt(target.rps)} rps · ${fmtMs(target.p99Ms)} · ${fmtMb(rssOf(target))}`
  return <StatRow label={label} val={fmtX(ratio)} detail={detail} />
}

export function Hero({ run }) {
  const rows = (run?.workloads ?? []).filter((w) => speedup(w) != null)
  if (!rows.length) return null
  const worst = rows.reduce((m, w) => (speedup(w) < speedup(m) ? w : m))
  const x = speedup(worst)
  const ok = x >= 1
  const fulMed = medianVs(run, 'fulmine')
  const goMed = medianVs(run, 'go')
  return (
    <article className={`card hero ${ok ? '' : 'card--bad'}`}>
      <p className="eyebrow">Worst-case speedup vs express@5.3.0 (floor 1.00x)</p>
      <p className="hero-value">{fmtX(x)}</p>
      <Status level={ok ? 'ok' : 'bad'}>
        {ok ? 'Never slower than Express' : 'Slower than Express'}: {friendlyName(worst)}
      </Status>
      <Meter value={x} />
      <dl>
        <Pair label="RPS" a={fmtInt(worst.express.rps)} b={fmtInt(worst.expressRs.rps)} />
        <Pair label="p99" a={fmtMs(worst.express.p99Ms)} b={fmtMs(worst.expressRs.p99Ms)} />
        {fulMed != null && (
          <StatRow label="vs fulmine.js" val={`med ${fmtX(fulMed)} · worst ${fmtX(worstVs(run, 'fulmine'))}`} />
        )}
        {goMed != null && (
          <StatRow label="vs Go net/http" val={`med ${fmtX(goMed)} · worst ${fmtX(worstVs(run, 'go'))}`} />
        )}
      </dl>
      <Prov run={run} />
    </article>
  )
}

// Red: slower than Express (owner gate). Green: express-rs beats fulmine.js on the card's headline metric.
const cardClass = (ok, beats) => (!ok ? 'card--bad' : beats ? 'card--win' : '')

function BeatsFulmine({ beats, ratio, word = 'faster' }) {
  return beats ? (
    <Status level="ok">
      beats fulmine.js · {fmtX(ratio)} {word}
    </Status>
  ) : null
}

export function SpeedTile({ w, run }) {
  const x = speedup(w)
  const ok = x == null || x >= 1
  const vf = speedupVs(w, 'fulmine')
  const beats = vf != null && vf >= 1
  const { express: e, expressRs: r } = w
  return (
    <article className={`card tile ${cardClass(ok, beats)}`}>
      <div>
        <h3>
          {friendlyName(w)}
          {relevanceOf(w.key).tier === 3 && <span className="tag tag--synth">synthetic</span>}
        </h3>
        <p className="card-sub">{concurrencyLabel(w.key)}</p>
      </div>
      <p className="value">{fmtX(x)}</p>
      <Status level={ok ? 'ok' : 'bad'}>{ok ? 'faster than Express' : 'slower than Express'}</Status>
      <BeatsFulmine beats={beats} ratio={vf} />
      <Meter value={x ?? 0} />
      <dl>
        <Pair label="RPS" a={fmtInt(e?.rps)} b={fmtInt(r?.rps)} />
        <Pair label="p99" a={fmtMs(e?.p99Ms)} b={fmtMs(r?.p99Ms)} />
        <Pair label="RSS" a={fmtMb(rssOf(e))} b={fmtMb(rssOf(r))} />
        <Pair label="errors" a={fmtInt(e?.errors)} b={fmtInt(r?.errors)} />
        <WinnerRows criteria={workloadCriteria(w)} />
        <BaselineSummary label="vs fulmine" ratio={speedupVs(w, 'fulmine')} target={w.fulmine} />
        <BaselineSummary label="vs Go" ratio={speedupVs(w, 'go')} target={w.go} />
      </dl>
      <Prov run={run} />
    </article>
  )
}

const ssePair = (row) => (row ? `${fmtMb(row.idleRssMb)} → ${fmtMb(row.heldRssMb)}` : 'n/r')

export function SseTile({ run }) {
  const sse = run?.sse
  if (!sse) return null
  const rows = sse.rows ?? {}
  const rs = rows['express-rs']
  const ratio = (base) => (rs?.heldRssMb != null && base?.heldRssMb > 0 ? rs.heldRssMb / base.heldRssMb : null)
  const ve = sse.vsExpress ?? ratio(rows.express)
  const vf = sse.vsFulmine ?? ratio(rows.fulmine)
  const vg = sse.vsGo ?? ratio(rows.go)
  return (
    <article className={`card tile ${cardClass(sse.pass, vf != null && vf <= 1)}`}>
      <h3>SSE {fmtInt(sse.streams)} idle streams</h3>
      <p className="value">{fmtMb(rs?.heldRssMb)}</p>
      <Status level={sse.pass ? 'ok' : 'bad'}>
        {fmtX(ve)} RSS vs Express · {sse.pass ? 'within <=0.40x goal' : 'above <=0.40x goal'}
      </Status>
      <BeatsFulmine beats={vf != null && vf <= 1} ratio={vf} word="the RSS" />
      <dl>
        <StatRow label="express" val={ssePair(rows.express)} muted={!rows.express} />
        <StatRow label="express-rs" val={ssePair(rs)} muted={!rs} />
        <StatRow label="fulmine.js" val={ssePair(rows.fulmine)} muted={!rows.fulmine} />
        <StatRow label="Go net/http" val={ssePair(rows.go)} muted={!rows.go} />
        <WinnerRows criteria={sseCriteria(sse)} />
        <StatRow label="RSS vs express (lower is better)" val={fmtX(ve)} muted={ve == null} />
        <StatRow label="RSS vs fulmine (lower is better)" val={fmtX(vf)} muted={vf == null} />
        <StatRow label="RSS vs Go (lower is better)" val={fmtX(vg)} muted={vg == null} />
      </dl>
      <Prov run={run} />
    </article>
  )
}

export function TlsTile({ w, run }) {
  const x = speedup(w)
  const ok = x == null || x >= 1
  const vf = speedupVs(w, 'fulmine')
  const beats = vf != null && vf >= 1
  const { express: e, expressRs: r } = w
  return (
    <article className={`card tile ${cardClass(ok, beats)}`}>
      <div>
        <h3>{friendlyName(w)}</h3>
        <p className="card-sub">TLS listener</p>
      </div>
      <p className="value">{fmtX(x)}</p>
      <Status level={ok ? 'ok' : 'bad'}>{ok ? 'faster than Express' : 'slower than Express'}</Status>
      <BeatsFulmine beats={beats} ratio={vf} />
      <Meter value={x ?? 0} />
      <dl>
        <Pair label="RPS" a={fmtInt(e?.rps)} b={fmtInt(r?.rps)} />
        <Pair label="p99" a={fmtMs(e?.p99Ms)} b={fmtMs(r?.p99Ms)} />
        <Pair label="RSS" a={fmtMb(rssOf(e))} b={fmtMb(rssOf(r))} />
        <Pair label="errors" a={fmtInt(e?.errors)} b={fmtInt(r?.errors)} />
        <WinnerRows criteria={workloadCriteria(w)} />
        <BaselineSummary label="vs fulmine" ratio={speedupVs(w, 'fulmine')} target={w.fulmine} />
        <BaselineSummary label="vs Go" ratio={speedupVs(w, 'go')} target={w.go} />
      </dl>
      <Prov run={run} />
    </article>
  )
}

export function TlsSection({ run }) {
  if (!run?.workloads?.length) return null
  return (
    <section aria-labelledby="h-tls">
      <h2 id="h-tls">TLS &amp; HTTP/2: express vs express-rs · fulmine.js · Go</h2>
      <div className="grid kpis">
        {run.workloads.map((w) => (
          <TlsTile key={w.key} w={w} run={run} />
        ))}
      </div>
      <div className="grid compares" style={{ marginTop: 16 }}>
        {run.workloads.map((w) => (
          <WorkloadCard key={w.key} w={w} run={run} />
        ))}
      </div>
    </section>
  )
}

export function CompatTile({ run }) {
  if (!run?.compat) return null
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
  const valid = runs.filter(Boolean)
  if (!valid.length) return null
  const sum = (side) => valid.flatMap((run) => run.workloads ?? []).reduce((n, w) => n + (w[side]?.errors ?? 0), 0)
  const has = (side) => valid.some((run) => (run.workloads ?? []).some((w) => w[side] != null))
  const [e, r, f, g] = ['express', 'expressRs', 'fulmine', 'go'].map((s) => (has(s) ? sum(s) : null))
  return (
    <article className="card tile">
      <h3>Non-2xx responses and socket errors</h3>
      <p className="value">{fmtInt(r)}</p>
      <Status level={r === 0 ? 'ok' : 'bad'}>{r === 0 ? 'clean on express-rs' : 'errors on express-rs'}</Status>
      <dl>
        <Pair label="express → express-rs" a={fmtInt(e)} b={fmtInt(r)} />
        <Pair label="fulmine → Go" a={fmtInt(f)} b={fmtInt(g)} />
      </dl>
      <Prov run={valid[0]} />
    </article>
  )
}

export function GcTile({ run }) {
  const g = run?.workloads?.[0]?.expressRs
  if (!g) return null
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
  const g = run?.workloads?.[0]?.expressRs
  if (!g) return null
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
  const w = run?.workloads?.[0]
  if (!w) return null
  const [e, r] = [w.express.rssMb.late, w.expressRs.rssMb.late]
  return (
    <article className="card tile">
      <h3>Resident memory (bare bridge)</h3>
      <p className="value">{r} MB</p>
      <Status level="warn">{(((r - e) / e) * 100).toFixed(0)}% more than Express</Status>
      <dl>
        <Pair label="RSS, last 10 s" a={`${e} MB`} b={`${r} MB`} />
        <WinnerRows criteria={workloadCriteria(w).filter((c) => c.metric === 'rss')} />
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
        Red means express-rs is slower than express@5.3.0 on that workload (hard floor 1.00x). Grey bars are Express,
        blue are express-rs, amber are fulmine.js, and cyan are Go net/http.
      </p>
      <p>
        On <code>static-br</code> and <code>static-gzip</code>, express-rs uses its built-in mtime-validated encoded
        static cache; Express, fulmine.js, and Go use their standard static + dynamic compression stacks. The uncached
        comparison is <code>dynamic-gzip</code> and <code>dynamic-br</code>: a fresh ~22 KB body per request, compressed
        per request on every target.
      </p>
      <p>
        <code>hello-pure</code> and <code>routes-pure</code> repeat <code>hello</code> and <code>routes-1000</code> with
        closure-free handlers and <code>Math.random()</code> as the per-request value, so express-rs route lowering can
        apply. The original rows keep their closure counter and stay in V8.
      </p>
      <p>
        {loaded} of {runs.length} runs were taken on a loaded machine (1-minute load at least half the thread count).
        Ratios are indicative, not exact. n/r means not recorded.
      </p>
    </aside>
  )
}
