import { useEffect, useState } from 'react'
import { Legend, WorkloadCard } from './bars.jsx'
import { isLoaded, latestOf, runs, runsOf, shortCpu, speedup } from './data.js'
import { HistoryChart } from './history.jsx'
import { CompatTile, ErrorsTile, GcTile, Hero, MemoryTile, NotesTile, RustOnlyTile, SpeedTile } from './tiles.jsx'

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
          <b>-rs</b> vs express@5.3.0
        </h1>
      </div>
      <div className="controls">
        <label>
          Workload run
          <select value={picked} onChange={(e) => onPick(Number(e.target.value))}>
            {workloadRuns.map((r, i) => (
              <option key={r.recordedAt} value={i}>
                {r.commit} · {r.date}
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

export default function App() {
  const workloadRuns = runsOf('workloads')
  const [picked, setPicked] = useState(workloadRuns.length - 1)
  const run = workloadRuns[picked]
  const bridge = latestOf('bridge-gate')
  const shown = [run, bridge]
  const history = runs.filter((r) => r.workloads?.some((w) => speedup(w) != null))
  return (
    <>
      <Header workloadRuns={workloadRuns} picked={picked} onPick={setPicked} />
      <main>
        <section className="grid kpis" aria-label="Key performance indicators">
          <Hero run={run} />
          <CompatTile run={latestOf('compat')} />
          <ErrorsTile runs={shown} />
          {run.workloads.map((w) => (
            <SpeedTile key={w.key} w={w} run={run} />
          ))}
          <SpeedTile w={bridge.workloads[0]} run={bridge} />
          <GcTile run={latestOf('gc-shim')} />
          <RustOnlyTile run={latestOf('gc-rust-only')} />
          <MemoryTile run={bridge} />
          <NotesTile runs={runs} />
        </section>
        <section aria-labelledby="h-compare">
          <h2 id="h-compare">Per workload: express vs express-rs</h2>
          <Legend />
          <div className="grid compares">
            {run.workloads.map((w) => (
              <WorkloadCard key={w.key} w={w} run={run} />
            ))}
            <WorkloadCard w={bridge.workloads[0]} run={bridge} />
          </div>
        </section>
        <section aria-labelledby="h-history">
          <h2 id="h-history">Speedup history across runs</h2>
          <div className="card">
            <HistoryChart runs={history} />
            <p className="caption">
              Points are runs in recording order, each with its own commit and load (hover for detail).{' '}
              {history.filter(isLoaded).length} of {history.length} runs were taken on a loaded machine, so read ratios
              as indicative.
            </p>
          </div>
        </section>
        <RunsTable />
      </main>
    </>
  )
}
