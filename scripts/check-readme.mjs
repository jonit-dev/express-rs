#!/usr/bin/env node
// PRD-RX-05 AC-4: run every fenced ```js block of README.md (or the file in argv[2]) against this checkout.
// Each block runs in its own `node` process, in a temp dir where `express-rs` resolves to this repo.
// A block must exit by itself inside TIMEOUT_MS: listen on port 0 and close the server.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const TIMEOUT_MS = 20_000
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const readme = path.resolve(process.argv[2] ?? path.join(root, 'README.md'))

function extractBlocks(text) {
  return [...text.matchAll(/^```js\n([\s\S]*?)^```$/gm)].map((m) => ({
    code: m[1],
    line: text.slice(0, m.index).split('\n').length,
  }))
}

function runBlock(dir, block, n) {
  const file = path.join(dir, `block-${n}.js`)
  fs.writeFileSync(file, block.code)
  const run = spawnSync(process.execPath, [file], { cwd: dir, encoding: 'utf8', timeout: TIMEOUT_MS })
  if (run.status === 0) return null
  const why =
    run.error?.code === 'ETIMEDOUT' ? `timed out after ${TIMEOUT_MS} ms (close the server?)` : `exit ${run.status}`
  return `${why}\n${run.stdout}${run.stderr}`
}

const blocks = extractBlocks(fs.readFileSync(readme, 'utf8'))
if (blocks.length === 0) {
  console.error(`${readme}: no js blocks found`)
  process.exit(1)
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-readme-'))
fs.mkdirSync(path.join(dir, 'node_modules'))
fs.symlinkSync(root, path.join(dir, 'node_modules', 'express-rs'), 'dir')
let failed = 0
try {
  blocks.forEach((block, i) => {
    const error = runBlock(dir, block, i + 1)
    console.log(`${error ? 'FAIL' : 'ok  '} block ${i + 1}/${blocks.length} (${path.basename(readme)}:${block.line})`)
    if (error) {
      failed++
      console.error(error)
    }
  })
} finally {
  fs.rmSync(dir, { recursive: true, force: true })
}
process.exit(failed ? 1 : 0)
