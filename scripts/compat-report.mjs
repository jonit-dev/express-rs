#!/usr/bin/env node
// Runs the vendored express@5.3.0 suite (test/express-compat) and writes compat-report.json.
//   node scripts/compat-report.mjs                 -> against express-rs
//   TARGET=express node scripts/compat-report.mjs  -> against real express (oracle check)
//   LANE=uv node scripts/compat-report.mjs         -> against express-rs on the libuv lane
//   --check-skips     every SKIPPED.md entry has a reason and names a real file
//   --check-vendored  vendored files match the upstream tag (needs network: git clone)
//   --file <path>     run one test file (fix loop)
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'

const root = new URL('..', import.meta.url).pathname
const compat = join(root, 'test/express-compat')
const args = process.argv.slice(2)
const TAG = 'v5.3.0'

function skips() {
  const path = join(compat, 'SKIPPED.md')
  if (!existsSync(path)) return new Map()
  const out = new Map()
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = /^- `([^`]+)`(?::\s*(.*))?$/.exec(line.trim())
    if (m) out.set(m[1], (m[2] ?? '').trim())
  }
  return out
}

if (args.includes('--check-skips')) {
  let bad = 0
  for (const [file, reason] of skips()) {
    const problem = !reason ? 'no reason' : !existsSync(join(compat, file)) ? 'no such file' : null
    if (problem) {
      bad++
      console.error(`${problem}: ${file}`)
    }
  }
  console.log(bad ? `check-skips: ${bad} problem(s)` : `check-skips: ok (${skips().size} skipped)`)
  process.exit(bad ? 1 : 0)
}

if (args.includes('--check-vendored')) {
  const tmp = mkdtempSync(join(tmpdir(), 'express-tag-'))
  try {
    const r = spawnSync(
      'git',
      ['clone', '-q', '--depth', '1', '--branch', TAG, 'https://github.com/expressjs/express.git', tmp],
      { stdio: 'inherit' },
    )
    if (r.status) process.exit(1)
    const d = spawnSync('diff', ['-r', join(tmp, 'test'), join(compat, 'test')], { encoding: 'utf8' })
    const e = spawnSync('diff', ['-r', join(tmp, 'examples'), join(compat, 'examples')], { encoding: 'utf8' })
    const out = (d.stdout + e.stdout).trim()
    console.log(out ? `check-vendored: DIFFERS\n${out}` : `check-vendored: ok (identical to ${TAG})`)
    process.exit(out ? 1 : 0)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

const fileArg = args.includes('--file') ? args[args.indexOf('--file') + 1] : null
const skipped = skips()
const listFiles = (dir) =>
  readdirSync(dir)
    .filter((f) => f.endsWith('.js') && statSync(join(dir, f)).isFile())
    .map((f) => join(dir, f))
const files = fileArg
  ? [join(compat, fileArg)]
  : [...listFiles(join(compat, 'test')), ...listFiles(join(compat, 'test/acceptance'))].filter(
      (f) => !skipped.has(relative(compat, f)),
    )

const reportFile = join(
  root,
  process.env.TARGET === 'express'
    ? 'compat-report.express.json'
    : process.env.LANE === 'uv'
      ? 'compat-report.uv.json'
      : 'compat-report.json',
)
const mocha = join(root, 'node_modules/.bin/mocha')
const run = spawnSync(
  mocha,
  [
    '--require',
    join(compat, 'test/support/env'),
    '--require',
    join(compat, 'support/supertest-shim.js'),
    '--reporter',
    'json',
    '--reporter-option',
    `output=${reportFile}.raw`,
    '--check-leaks',
    '--timeout',
    '5000',
    '--exit',
    ...files,
  ],
  { cwd: compat, encoding: 'utf8', env: process.env, maxBuffer: 1 << 28 },
)
if (!existsSync(`${reportFile}.raw`)) {
  console.error(run.stdout, run.stderr)
  process.exit(2)
}
const raw = JSON.parse(readFileSync(`${reportFile}.raw`, 'utf8'))
rmSync(`${reportFile}.raw`)
const perFile = {}
const bump = (t, k) => {
  const f = relative(compat, t.file ?? 'unknown')
  perFile[f] ??= { pass: 0, fail: 0, pending: 0, failures: [] }
  perFile[f][k]++
  if (k === 'fail') perFile[f].failures.push(`${t.fullTitle}: ${(t.err?.message ?? '').split('\n')[0].slice(0, 200)}`)
}
for (const t of raw.passes) bump(t, 'pass')
for (const t of raw.failures) bump(t, 'fail')
for (const t of raw.pending) bump(t, 'pending')
const pass = raw.passes.length
const fail = raw.failures.length
const rate = pass + fail ? (100 * pass) / (pass + fail) : 0
writeFileSync(
  reportFile,
  JSON.stringify(
    {
      target: process.env.TARGET ?? 'express-rs',
      tag: TAG,
      pass,
      fail,
      pending: raw.pending.length,
      rate,
      skippedFiles: [...skipped.keys()],
      perFile,
    },
    null,
    2,
  ),
)
console.log(
  `${process.env.TARGET ?? 'express-rs'}: ${pass}/${pass + fail} passed (${rate.toFixed(1)}%), ${raw.pending.length} pending, ${skipped.size} files skipped -> ${relative(root, reportFile)}`,
)
