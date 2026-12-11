// PRD-RX-29: the addon caps glibc malloc arenas at load, so Tokio workers and the V8 thread share arenas and RSS does
// not keep the load peak. Each case runs in a child process because the cap is applied once, when the addon loads.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { isExpress } from './_target.mjs'

const glibc = process.platform === 'linux' && Boolean(process.report.getReport().header.glibcVersionRuntime)
const skip = isExpress || !glibc // the cap is express-rs's, and only glibc has arenas

const capIn = (env) =>
  Number(
    execFileSync(process.execPath, ['-p', "require('./index.js').arenaCap()"], {
      cwd: new URL('../..', import.meta.url),
      env: { ...process.env, MALLOC_ARENA_MAX: undefined, ...env },
      encoding: 'utf8',
    }),
  )

test('AC-2: loading the addon caps malloc arenas at 2', { skip }, () => {
  assert.equal(capIn({}), 2)
})

test('AC-2: a MALLOC_ARENA_MAX set by the user is left alone', { skip }, () => {
  assert.equal(capIn({ MALLOC_ARENA_MAX: '5' }), 0)
})
