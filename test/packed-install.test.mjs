// PRD-RX-57 AC-1: the packed-release check must pass a good assembly and name every bad one.
// Fixtures are hand-built tarballs, so this runs on every target without a release build.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'
import { parseTriple } from '@napi-rs/cli'
import { platformFields } from '../scripts/check-packed-release.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const abis = pkg.napi.targets.map((target) => parseTriple(target).platformArchABI)
const binding = (abi) => `${pkg.napi.binaryName}.${abi}.node`

function tarEntry(name, content) {
  const header = Buffer.alloc(512)
  header.write(name, 0, 100)
  header.write('0000644\0', 100)
  header.write('0000000\0', 108)
  header.write('0000000\0', 116)
  header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124)
  header.write(
    `${Math.floor(Date.now() / 1000)
      .toString(8)
      .padStart(11, '0')}\0`,
    136,
  )
  header.write('        ', 148)
  header.write('0', 156)
  header.write('ustar\0', 257)
  header.write('00', 263)
  const sum = header.reduce((total, byte) => total + byte, 0)
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148)
  const padding = Buffer.alloc((512 - (content.length % 512)) % 512)
  return Buffer.concat([header, content, padding])
}

function tarball(entries) {
  const blocks = Object.entries(entries).map(([name, content]) => tarEntry(name, content))
  return zlib.gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]))
}

function defaultDeps() {
  return Object.fromEntries(abis.map((abi) => [`${pkg.name}-${abi}`, pkg.version]))
}

// One knobs object per failure keeps each test to the mutation it asserts.
function build({
  deps = defaultDeps(),
  looseAddon = false,
  binary = () => null,
  skip = null,
  fields = (abi) => platformFields(abi),
  rootExtra = {},
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'packed-install-'))
  const artifacts = path.join(dir, 'artifacts')
  fs.mkdirSync(artifacts)
  const manifest = {
    ...pkg,
    optionalDependencies: deps,
    files: ['lib', 'index.js', 'index.d.ts', 'types'],
    ...rootExtra,
  }
  const entries = {
    'package/package.json': Buffer.from(JSON.stringify(manifest)),
    'package/index.js': Buffer.from('x'),
  }
  if (looseAddon) entries[`package/${binding(abis[0])}`] = Buffer.from('addon')
  fs.writeFileSync(path.join(dir, `${pkg.name}-${pkg.version}.tgz`), tarball(entries))
  for (const abi of abis) {
    if (abi === skip) continue
    const bytes = Buffer.from(`addon ${abi}`)
    fs.writeFileSync(path.join(artifacts, binding(abi)), bytes)
    const platform = { name: `${pkg.name}-${abi}`, version: pkg.version, main: binding(abi), ...fields(abi) }
    const packed = {
      'package/package.json': Buffer.from(JSON.stringify(platform)),
      [`package/${binding(abi)}`]: binary(abi) ?? bytes,
    }
    fs.writeFileSync(path.join(dir, `${pkg.name}-${abi}-${pkg.version}.tgz`), tarball(packed))
  }
  return { dir, artifacts }
}

function failures(options) {
  const { dir, artifacts } = build(options)
  return { dir, ...failuresIn(dir, artifacts) }
}

const failureFor = failures

function failuresIn(dir, artifacts) {
  const run = spawnSync(
    process.execPath,
    [path.join(root, 'scripts/check-packed-release.mjs'), dir, '--artifacts', artifacts],
    {
      encoding: 'utf8',
    },
  )
  return { status: run.status, output: `${run.stdout}${run.stderr}` }
}

test('a complete assembly passes and every tarball is reported', (t) => {
  const { dir, artifacts } = build()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const run = failuresIn(dir, artifacts)
  assert.equal(run.status, 0, run.output)
  assert.ok(run.output.includes(`ok ${dir}: ${abis.length + 1} tarballs`), run.output)
})

test('a missing optional dependency fails', (t) => {
  const deps = defaultDeps()
  delete deps[`${pkg.name}-win32-x64-msvc`]
  const run = failures({ deps })
  t.after(() => fs.rmSync(run.dir, { recursive: true, force: true }))
  assert.equal(run.status, 1)
  assert.match(run.output, /FAIL root optionalDependencies: missing express-rs-win32-x64-msvc/)
})

test('a platform package labelled for the wrong libc or cpu fails', (t) => {
  // A musl tarball that claims glibc installs on the wrong machines, and a linux package that drops `libc`
  // matches both libc flavours, so npm would take both arch twins. Both are checked structurally.
  const wrongLibc = failureFor({ fields: (abi) => ({ ...platformFields(abi), libc: ['musl'] }) })
  t.after(() => fs.rmSync(wrongLibc.dir, { recursive: true, force: true }))
  assert.equal(wrongLibc.status, 1)
  assert.match(wrongLibc.output, /FAIL express-rs-linux-x64-gnu: libc \["musl"\] != \["glibc"\]/)
  // A `libc` on a platform that has none is a label npm would honour just as wrongly.
  assert.match(wrongLibc.output, /FAIL express-rs-darwin-arm64: libc \["musl"\] on a platform that has none/)
  const noLibc = failureFor({
    fields: (abi) => {
      const { libc, ...rest } = platformFields(abi)
      return rest
    },
  })
  t.after(() => fs.rmSync(noLibc.dir, { recursive: true, force: true }))
  assert.equal(noLibc.status, 1)
  assert.match(noLibc.output, /FAIL express-rs-linux-x64-gnu: libc undefined != \["glibc"\]/)
  const wrongCpu = failureFor({ fields: (abi) => ({ ...platformFields(abi), cpu: ['arm64'] }) })
  t.after(() => fs.rmSync(wrongCpu.dir, { recursive: true, force: true }))
  assert.equal(wrongCpu.status, 1)
  assert.match(wrongCpu.output, /FAIL express-rs-darwin-x64: cpu \["arm64"\] != \["x64"\]/)
})

test('a root package that declares a platform field fails', (t) => {
  // The root must install everywhere; a stray `os` would hide it from most machines.
  const run = failures({ rootExtra: { os: ['linux'] } })
  t.after(() => fs.rmSync(run.dir, { recursive: true, force: true }))
  assert.equal(run.status, 1)
  assert.match(run.output, /FAIL root package.json: unexpected os/)
})

test('a wrong pinned version and an extra package both fail', (t) => {
  const deps = { ...defaultDeps(), [`${pkg.name}-darwin-x64`]: '9.9.9', [`${pkg.name}-freebsd-x64`]: pkg.version }
  const run = failures({ deps })
  t.after(() => fs.rmSync(run.dir, { recursive: true, force: true }))
  assert.equal(run.status, 1)
  assert.match(
    run.output,
    new RegExp(`FAIL root optionalDependencies: ${pkg.name}-darwin-x64@9\\.9\\.9 != ${pkg.version}`),
  )
  assert.match(run.output, /FAIL root optionalDependencies: unexpected express-rs-freebsd-x64/)
})

test('a loose addon in the root package fails', (t) => {
  const run = failures({ looseAddon: true })
  t.after(() => fs.rmSync(run.dir, { recursive: true, force: true }))
  assert.equal(run.status, 1)
  assert.match(run.output, /FAIL express-rs: packed a loose addon package\/express-rs\.[a-z0-9-]+\.node/)
})

test('a missing platform package fails before any install', (t) => {
  const run = failures({ skip: 'darwin-arm64' })
  t.after(() => fs.rmSync(run.dir, { recursive: true, force: true }))
  assert.equal(run.status, 1)
  assert.match(run.output, /FAIL missing express-rs-darwin-arm64 tarball \(darwin-arm64\)/)
})

test('a platform addon that differs from its artifact fails', (t) => {
  const run = failures({ binary: (abi) => (abi === 'linux-arm64-musl' ? Buffer.from('tampered') : null) })
  t.after(() => fs.rmSync(run.dir, { recursive: true, force: true }))
  assert.equal(run.status, 1)
  assert.match(run.output, /FAIL express-rs-linux-arm64-musl: express-rs\.linux-arm64-musl\.node bytes differ/)
})

test('a platform tarball with no addon fails', (t) => {
  const { dir, artifacts } = build()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const folder = `${pkg.name}-linux-x64-gnu-${pkg.version}.tgz`
  const platform = { name: `${pkg.name}-linux-x64-gnu`, version: pkg.version }
  fs.writeFileSync(path.join(dir, folder), tarball({ 'package/package.json': Buffer.from(JSON.stringify(platform)) }))
  const run = failuresIn(dir, artifacts)
  assert.equal(run.status, 1)
  assert.match(run.output, /FAIL express-rs-linux-x64-gnu: missing package\/express-rs\.linux-x64-gnu\.node/)
})
