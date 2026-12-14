import { fmtX, hostOf, isLoaded, metricOf } from './data.js'
import { buildFocus, coresText, cpuGapText, fulmineTarget, gapText, PEERS } from './focus.js'
import { Check, Cross, Status } from './parts.jsx'
import { NOT_MEASURED, TIERS } from './relevance.js'

const SHORT = { express: 'Express', fulmine: 'fulmine', go: 'Go' }
const MAX_VISIBLE = 5

// At most MAX_VISIBLE items show. The rest sit behind a disclosure.
function Capped({ items, render, noun = 'more', className }) {
  const head = items.slice(0, MAX_VISIBLE)
  const rest = items.slice(MAX_VISIBLE)
  return (
    <>
      <ol className={className}>{head.map(render)}</ol>
      {rest.length > 0 && (
        <details className="more">
          <summary>
            Show {rest.length} {noun}
          </summary>
          <ol className={className}>{rest.map(render)}</ol>
        </details>
      )}
    </>
  )
}

// Above 1.00x always means express-rs is better, for RSS and p99 too (the ratio is flipped there).
function Chip({ peer, x, metric }) {
  if (x == null) return <span className="vchip vchip--na">{SHORT[peer]} not run</span>
  const ok = x >= (peer === 'fulmine' ? fulmineTarget(metric) : 1)
  return (
    <span className={`vchip ${ok ? 'vchip--ok' : 'vchip--bad'}`}>
      {ok ? <Check /> : <Cross />}
      {SHORT[peer]} {fmtX(x)}
    </span>
  )
}

function Standing({ r }) {
  if (r.state === 'missing') return <p className="fstand fstand--na">not recorded yet</p>
  if (r.state === 'gate') {
    return (
      <div className="fstand">
        <Status level={r.gate.level}>{r.gate.text}</Status>
        <span className="fnote">{r.gate.note}</span>
      </div>
    )
  }
  const raw = ['express', 'expressRs', 'fulmine', 'go'].map((s) => `${s}: ${r.mm.fmt(r.vals[s])}`).join(' · ')
  return (
    <div className="fstand" title={raw}>
      {r.vsCpu && <Metric metric="cpu" mm={metricOf('cpu')} vals={r.cpuVals} vs={r.vsCpu} />}
      <Metric metric={r.rel.metric} mm={r.mm} vals={r.vals} vs={r.vs} />
      {r.vsAlso && <Metric metric={r.rel.also} mm={r.alsoMm} vals={r.alsoVals} vs={r.vsAlso} />}
    </div>
  )
}

function Metric({ metric, mm, vals, vs }) {
  return (
    <>
      <p className="fval">
        <span className="fmetric">{mm.short}</span> <strong>{mm.fmt(vals.expressRs)}</strong>
      </p>
      <p className="chips">
        {PEERS.map((p) => (
          <Chip key={p} peer={p} metric={metric} x={vs[p]} />
        ))}
      </p>
    </>
  )
}

function MatterRow({ r }) {
  const synthetic = r.rel.tier === 3
  return (
    <li
      className={`frow ${synthetic ? 'frow--synth' : ''} ${r.state === 'missing' ? 'frow--na' : ''} ${r.badGate ? 'frow--bad' : ''}`}
      title={r.rel.caveat ? `Caveat: ${r.rel.caveat}` : undefined}
    >
      <span className="wt" title={`Weight ${r.rel.weight} of 10. Editorial judgment: edit dashboard/src/relevance.js.`}>
        <b>{r.rel.weight}</b>
        <i>weight</i>
      </span>
      <div className="fmain">
        <h4>
          {r.label}
          {synthetic && <span className="tag tag--synth">synthetic / micro-benchmark</span>}
          {r.rel.unrated && <span className="tag tag--unrated">unrated</span>}
        </h4>
        <p className="why">{r.rel.why}</p>
        {r.rel.caveat && <p className="caveat">Caveat: {r.rel.caveat}</p>}
      </div>
      <Standing r={r} />
    </li>
  )
}

function Tier({ tier, rows }) {
  const t = TIERS[tier]
  if (!rows.length) return null
  if (tier === 3) {
    return (
      <details className="tier tier--3">
        <summary>
          <strong>Tier 3 · {t.name}</strong>
          <span>
            {rows.length} rows · {t.hint}
          </span>
        </summary>
        <Capped
          items={rows}
          noun="more synthetic rows"
          className="flist"
          render={(r) => <MatterRow key={r.key} r={r} />}
        />
      </details>
    )
  }
  return (
    <div className={`tier tier--${tier}`}>
      <h3>
        Tier {tier} · {t.name} <span className="hint tier-hint">{t.hint}</span>
      </h3>
      <Capped
        items={rows}
        noun={`more tier ${tier} rows`}
        className="flist"
        render={(r) => <MatterRow key={r.key} r={r} />}
      />
    </div>
  )
}

function fixLine(r) {
  if (r.belowExpress) return `${fmtX(r.rpsVsExpress)} of Express RPS: below the 1.00x gate`
  if (r.gate) return `${r.gate.text} · ${r.gate.note}`
  const cpu = r.vsCpu?.fulmine < fulmineTarget('cpu') ? cpuGapText(r, 'fulmine') : null
  const main = !(r.vs?.fulmine >= fulmineTarget(r.rel.metric)) ? gapText(r, 'fulmine') : null
  const also = r.vsAlso?.fulmine < fulmineTarget(r.rel.also) ? gapText(r, 'fulmine', true) : null
  return [cpu, main, also].filter(Boolean).join(' · ')
}

function FixNext({ items, more }) {
  return (
    <article className="card fixcard">
      <h3>Fix next</h3>
      <p className="hint">
        Target: half of fulmine's CPU per request (2× efficiency), parity on other metrics. Gate failures go first.
      </p>
      {items.length === 0 ? (
        <Status level="ok">No recorded tier 1–2 comparison misses its target</Status>
      ) : (
        <ol className="fixlist">
          {items.map((r, i) => (
            <li key={r.key}>
              <span className="n">{i + 1}</span>
              <div>
                <p className="fixhead">
                  <b>{r.label}</b> <span className="tiertag">tier {r.rel.tier}</span>
                </p>
                <p className="gap">{fixLine(r)}</p>
                {coresText(r) && <p className="fnote">{coresText(r)}</p>}
                {r.vs?.go != null && r.vs.go < 1 && <p className="fnote">Go stretch: {gapText(r, 'go')}</p>}
              </div>
            </li>
          ))}
        </ol>
      )}
      {more.length > 0 && (
        <p className="fnote">
          and {more.length} more: {more.map((r) => r.label).join(', ')}
        </p>
      )}
    </article>
  )
}

function Winning({ items, synth }) {
  return (
    <article className="card wincard">
      <h3>Already winning</h3>
      <p className="hint">Tier 1–2 rows meeting the Fulmine targets.</p>
      {items.length === 0 ? (
        <p className="fnote">None in this run.</p>
      ) : (
        <Capped
          items={items}
          noun="more winning rows"
          className="winlist"
          render={(r) => (
            <li key={r.key}>
              <Check />
              <b>{r.label}</b>
              <span className="good">
                {fmtX(r.vs.fulmine)} {r.mm.high ? '' : 'better '}
                {r.mm.short} vs fulmine
              </span>
              <span className="tiertag">tier {r.rel.tier}</span>
            </li>
          )}
        />
      )}
      {synth.length > 0 && (
        <p className="fnote synth-line">
          Synthetic wins, not production proof:{' '}
          {synth
            .slice(0, 4)
            .map((r) => `${r.key} ${fmtX(r.vs.fulmine)}`)
            .join(', ')}{' '}
          vs fulmine.
        </p>
      )}
    </article>
  )
}

function Sources({ sources }) {
  const hosts = new Set(sources.filter(([, r]) => r.cpu).map(([, r]) => hostOf(r)))
  return (
    <div className="prov focus-prov">
      <strong>Rows read from</strong>
      {sources.map(([name, r]) => (
        <span key={name}>
          {name} <code>{r.commit}</code> {r.date}
          {r.cpu ? ` · ${hostOf(r)}` : ''}
          {isLoaded(r) ? ' · loaded' : ''}
        </span>
      ))}
      {hosts.size > 1 && (
        <span className="prov-warn">Hosts differ across these sources: read the ratios, not the absolute numbers.</span>
      )}
    </div>
  )
}

function HowToRead() {
  return (
    <article className="card notes howto">
      <h3>How to read this</h3>
      <ul>
        <li>
          Weights and tiers are an editorial judgment, not a measurement. Edit <code>dashboard/src/relevance.js</code>.
        </li>
        <li>
          Checks require half of fulmine's CPU per request and parity elsewhere. Lower CPU, RSS and p99 score higher.
        </li>
        <li>Cores burned = RPS × CPU per request: an unpinned row can win RPS by burning more cores.</li>
        <li>Fix next ranks by weight × fractional shortfall from target. Gate failures come first.</li>
        <li>Tier 3 rows are synthetic. They never lead a headline. Rows with no data show "not recorded yet".</li>
      </ul>
    </article>
  )
}

function NotMeasured() {
  return (
    <article className="card notes">
      <h3>Not measured yet</h3>
      <p className="hint">Gaps between these benchmarks and a real production service.</p>
      <Capped
        items={NOT_MEASURED}
        noun="more gaps"
        className="gaplist"
        render={(g) => (
          <li key={g.name}>
            <b>{g.name}</b> <span className="tiertag">effort {g.effort}</span>
            <span className="fnote">{g.why}</span>
          </li>
        )}
      />
    </article>
  )
}

export function FocusSection(props) {
  const f = buildFocus(props)
  const first = f.fix[0]
  const byTier = (t) => f.rows.filter((r) => r.rel.tier === t)
  return (
    <section aria-labelledby="h-focus" className="focus">
      <h2 id="h-focus">Production focus: which benchmarks matter</h2>
      <p className="focus-tldr">
        {first ? (
          <>
            <strong>Focus first:</strong> {first.label}, {fixLine(first)}.
          </>
        ) : (
          <strong>No recorded tier 1–2 comparison misses its target in this run.</strong>
        )}
      </p>
      <p className="focus-counts">
        <span className="fnote">Tier 1-2 rows</span>
        <Status level="ok">On target {f.counts.leads}</Status>
        <Status level={f.counts.trails ? 'bad' : 'ok'}>Below target {f.counts.trails}</Status>
        <Status level={f.counts.gates ? 'bad' : 'ok'}>Fail a gate, any tier: {f.counts.gates}</Status>
      </p>
      <div className="focus-grid">
        <div className="focus-main">
          <h3 className="focus-h">What matters most in production</h3>
          <Tier tier={1} rows={byTier(1)} />
          <Tier tier={2} rows={byTier(2)} />
          <Tier tier={3} rows={byTier(3)} />
        </div>
        <aside className="focus-side">
          <FixNext items={f.fix} more={f.fixMore} />
          <Winning items={f.winning} synth={f.synthWins} />
        </aside>
      </div>
      <div className="grid compares focus-notes">
        <HowToRead />
        <NotMeasured />
      </div>
      <Sources sources={f.sources} />
    </section>
  )
}
