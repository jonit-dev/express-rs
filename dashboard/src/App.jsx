import { useEffect, useState } from 'react'
import { EqualCoreCard, Legend, Scoreboard, WorkloadCard } from './bars.jsx'
import {
  BASELINE_LABELS,
  BASELINES,
  equalCoreCriteria,
  friendlyName,
  hostOf,
  isLoaded,
  latestOf,
  runs,
  runsOf,
  shortCpu,
  speedup,
  speedupVs,
  sseCriteria,
  TARGETS,
  workloadCriteria,
} from './data.js'
import { FocusSection } from './focus.jsx'
import { HistoryChart } from './history.jsx'
import {
  CompatTile,
  ErrorsTile,
  GcTile,
  Hero,
  MemoryTile,
  NotesTile,
  RustOnlyTile,
  SpeedTile,
  SseTile,
  TlsSection,
} from './tiles.jsx'

const THEMES = ['system', 'light', 'dark']

function useTheme() {
  const [theme, setTheme] = useState(() => localStorage.getItem('theme') ?? 'system')
  useEffect(() => {
    const root = document.documentElement
    if (theme === 'system') delete root.dataset.theme
    else root.dataset.theme = theme
    localStorage.setItem('theme', theme)
  }, [theme])
  return [theme, () => setTheme(THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length])]
}

function Header({ workloadRuns, picked, onPick }) {
  const [theme, cycle] = useTheme()
  return (
    <header className="top">
      <div>
        <p className="eyebrow">Internal benchmark dashboard</p>
        <h1>
          <span>express</span>
          <b>-rs</b> vs express · fulmine.js · Go
        </h1>
      </div>
      <div className="controls">
        <label>
          Workload run
          <select value={picked} onChange={(e) => onPick(Number(e.target.value))}>
            {workloadRuns.map((r, i) => (
              <option key={r.recordedAt} value={i}>
                {r.commit} · {r.date} · {hostOf(r)}
                {r.lane ? ` · ${r.lane}` : ''}
                {isLoaded(r) ? ' · loaded' : ''}
              </option>
            ))}
          </select>
        </label>
        <button type="button" onClick={cycle} aria-label={`Theme: ${theme}. Click to change.`}>
          Theme: {theme}
        </button>
      </div>
    </header>
  )
}

function RunsTable() {
  return (
    <details className="card table-view">
      <summary>All recorded runs ({runs.length}): table view and provenance</summary>
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th>Suite</th>
              <th>Commit</th>
              <th>Date</th>
              <th>CPU</th>
              <th>Load</th>
              <th>oha</th>
              <th>Source</th>
            </tr>
          </thead>
          <tbody>
            {[...runs].reverse().map((r) => (
              <tr key={r.recordedAt + r.suite}>
                <td>{r.suite}</td>
                <td>
                  <code>{r.commit}</code>
                </td>
                <td>{r.date}</td>
                <td>{shortCpu(r.cpu)}</td>
                <td className={isLoaded(r) ? 'prov-warn' : ''}>{r.load != null ? `${r.load}/${r.threads}` : 'n/r'}</td>
                <td>{r.oha?.flags ?? 'n/a'}</td>
                <td title={r.note}>{r.source}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  )
}

function presentTargets(run, bridge) {
  const workloads = [...(run?.workloads ?? []), ...(bridge?.workloads ?? [])]
  return TARGETS.filter(
    (t) =>
      workloads.some((w) => w[t.key] != null) ||
      (t.key === 'fulmine' && run?.equalCore?.fulmineCluster != null) ||
      (t.key === 'go' && run?.equalCore?.go != null),
  )
}

// Every criterion shown on the page (all workloads, equal-core, bridge, TLS) and the express-rs vs express gate.
function scoreInputs(run, bridge, tls) {
  const rows = [...(run?.workloads ?? []), ...(bridge?.workloads ?? []), ...(tls?.workloads ?? [])]
  const criteria = [
    ...rows.flatMap(workloadCriteria),
    ...[run?.equalCore, run?.equalCoreHello].filter(Boolean).flatMap(equalCoreCriteria),
    ...sseCriteria(run?.sse),
  ]
  const gate = rows.filter((w) => speedup(w) != null).map((w) => ({ name: friendlyName(w), x: speedup(w) }))
  return { criteria: criteria.filter((c) => c.rows.some((r) => r.win)), gate }
}

export default function App() {
  const workloadRuns = runsOf('workloads')
  const [picked, setPicked] = useState(Math.max(0, workloadRuns.length - 1))
  const [baseline, setBaseline] = useState('express')
  const run = workloadRuns[picked]
  const bridge = latestOf('bridge-gate')
  const tls = latestOf('tls')
  const shown = [run, bridge, tls].filter(Boolean)
  const history = runs.filter((r) => r.workloads?.some((w) => BASELINES.some((b) => speedupVs(w, b) != null)))
  const activeHistory = history.filter((r) => r.workloads?.some((w) => speedupVs(w, baseline) != null))
  const hosts = new Set(activeHistory.map(hostOf))
  const targets = presentTargets(run, bridge)
  const score = scoreInputs(run, bridge, tls)
  return (
    <>
      <Header workloadRuns={workloadRuns} picked={picked} onPick={setPicked} />
      <main>
        {run && (
          <FocusSection
            run={run}
            bridge={bridge}
            tls={tls}
            compat={latestOf('compat')}
            alpine={latestOf('alpine-install')}
            gc={latestOf('gc-shim')}
          />
        )}
        <details className="detail">
          <summary className="detail-sum">
            <b>Detail</b> <span>scoreboard, every workload tile, per-workload bars, TLS</span>
          </summary>
          {run && (
            <section aria-labelledby="h-score">
              <h2 id="h-score">Who wins each criterion</h2>
              <Scoreboard {...score} />
            </section>
          )}
          {run && (
            <section className="grid kpis" aria-label="Key performance indicators">
              <Hero run={run} />
              <CompatTile run={latestOf('compat')} />
              <ErrorsTile runs={shown} />
              <SseTile run={run} />
              {run.workloads.map((w) => (
                <SpeedTile key={w.key} w={w} run={run} />
              ))}
              {bridge && <SpeedTile w={bridge.workloads[0]} run={bridge} />}
              <GcTile run={latestOf('gc-shim')} />
              <RustOnlyTile run={latestOf('gc-rust-only')} />
              <MemoryTile run={bridge} />
              <NotesTile runs={runs} />
            </section>
          )}
          {run && (
            <section aria-labelledby="h-compare">
              <h2 id="h-compare">Per workload: express vs express-rs · fulmine.js · Go</h2>
              <Legend targets={targets} />
              <div className="grid compares">
                {run.workloads.map((w) => (
                  <WorkloadCard key={w.key} w={w} run={run} />
                ))}
                <EqualCoreCard name="json-post" eq={run.equalCore} run={run} />
                <EqualCoreCard name="hello" eq={run.equalCoreHello} run={run} />
                {bridge && <WorkloadCard w={bridge.workloads[0]} run={bridge} />}
              </div>
            </section>
          )}
          <TlsSection run={tls} />
        </details>
        <section aria-labelledby="h-history">
          <div className="section-head">
            <h2 id="h-history">Speedup history across runs</h2>
            <fieldset className="seg" aria-label="History baseline">
              {BASELINES.map((b) => (
                <button key={b} type="button" aria-pressed={baseline === b} onClick={() => setBaseline(b)}>
                  vs {BASELINE_LABELS[b]}
                </button>
              ))}
            </fieldset>
          </div>
          <div className="card">
            <HistoryChart runs={history} baseline={baseline} />
            <p className="caption">
              Points are runs in recording order, each with its own commit, host and load (hover for detail).{' '}
              {activeHistory.filter(isLoaded).length} of {activeHistory.length} runs were taken on a loaded machine, so
              read ratios as indicative.{' '}
              {hosts.size > 1
                ? `Runs came from ${hosts.size} hosts (${[...hosts].join(', ')}): a dashed line marks a host change. `
                : `All runs came from ${[...hosts].join(', ')}. `}
              The chart plots ratios only. Absolute RPS from different hosts is not comparable.
            </p>
          </div>
        </section>
        <RunsTable />
      </main>
    </>
  )
}
