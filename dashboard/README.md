# express-rs benchmark dashboard

Internal Vite + React app that compares express-rs with `express@5.3.0`: speedup, p99, GC pause, compat pass rate and errors.
It is not published: the root `package.json` `files` field ships only `lib`, `index.js` and `index.d.ts`.

```sh
npm run dashboard            # from the repo root: installs dashboard/ deps, then serves http://localhost:5173
# or: cd dashboard && npm install && npm run dev
cd dashboard && npm run build   # static build to dashboard/dist
```

## Data

The app reads every `bench/results/*.json` (Vite glob import). The dev server reloads the page when a file is added or changed.

- `bench/workloads.sh` and `bench/gc.sh [shim|rust-only]` write one file per run through `bench/result.js`. Their markdown output is unchanged.
- Fields: `suite` (`workloads`, `bridge-gate`, `gc-shim`, `gc-rust-only`, `compat`), `date`, `recordedAt`, `commit`, `dirty`, `cpu`, `threads`, `load`, `node`, `oha` (`flags`, `connections`, `durationSec`, `runs`), `source`, `note`.
- Per workload: `{ key, name, express: { rps, p99Ms, errors }, expressRs: { rps, p99Ms, errors } }`. The GC suites add `gcEventsPer100k`, `gcPauseMsPer100k`, `jsCalls` and have `express: null`. `compat` has `compat.express` and `compat.expressRs` as `{ passed, total }`.
- The six seed files are transcribed from the RX-01, RX-03, RX-04 and RX-06 PRDs. Each names its source PRD and commit. `n/r` in the UI means the PRD did not record that number.
- Every number shows its commit, date, load and oha flags. A run is flagged "loaded machine" when the 1-minute load average is at least half the thread count.

Never invent numbers: add a file only from a real run or a PRD table.
