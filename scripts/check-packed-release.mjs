#!/usr/bin/env node
// PRD-RX-57 AC-1: verify the tarballs assembled for a release before anything installs them.
// Reads .tgz files with node:zlib only, so the check needs no tar package and no network.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'
import { parseTriple } from '@napi-rs/cli'

const BLOCK = 512
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function text(buffer, start, size) {
  return buffer
    .subarray(start, start + size)
    .toString('utf8')
    .replace(/\0.*$/s, '')
}

export function readTarball(file) {
  const data = zlib.gunzipSync(fs.readFileSync(file))
  const files = new Map()
  let offset = 0
  let longName = null
  while (offset + BLOCK <= data.length && !data.subarray(offset, offset + BLOCK).every((byte) => byte === 0)) {
    const block = data.subarray(offset, offset + BLOCK)
    const size = Number.parseInt(text(block, 124, 12).trim() || '0', 8)
    const type = text(block, 156, 1)
    const body = data.subarray(offset + BLOCK, offset + BLOCK + size)
    const prefix = text(block, 345, 155)
    const name = longName ?? (prefix ? `${prefix}/${text(block, 0, 100)}` : text(block, 0, 100))
    longName = null
    if (type === 'L') longName = body.toString('utf8').replace(/\0.*$/s, '')
    else if (type === '0' || type === '\0') files.set(name, body)
    offset += BLOCK + Math.ceil(size / BLOCK) * BLOCK
  }
  return files
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

// The seven platform packages napi derives from package.json `napi.targets`, keyed by ABI.
function expectedPlatforms(manifest) {
  const platforms = new Map()
  for (const target of manifest.napi.targets) {
    const abi = parseTriple(target).platformArchABI
    platforms.set(abi, {
      package: `${manifest.name}-${abi}`,
      abi,
      binary: `${manifest.napi.binaryName}.${abi}.node`,
    })
  }
  return platforms
}

function readPackages(packDir) {
  const packages = new Map()
  const errors = []
  const tarballs = fs.existsSync(packDir) ? fs.readdirSync(packDir).filter((file) => file.endsWith('.tgz')) : []
  if (tarballs.length === 0) errors.push(`no tarballs in ${packDir}`)
  for (const tarball of tarballs) {
    const files = readTarball(path.join(packDir, tarball))
    const manifestFile = files.get('package/package.json')
    if (!manifestFile) {
      errors.push(`${tarball}: no package/package.json`)
      continue
    }
    packages.set(JSON.parse(manifestFile.toString('utf8')).name, { files, manifest: JSON.parse(manifestFile) })
  }
  return { packages, errors }
}

function checkOptionalDependencies(manifest, platforms, version) {
  const errors = []
  const deps = manifest.optionalDependencies ?? {}
  for (const { package: name } of platforms.values()) {
    if (!(name in deps)) errors.push(`root optionalDependencies: missing ${name}`)
    else if (deps[name] !== version) errors.push(`root optionalDependencies: ${name}@${deps[name]} != ${version}`)
  }
  const wanted = new Set([...platforms.values()].map((platform) => platform.package))
  for (const name of Object.keys(deps)) {
    if (!wanted.has(name)) errors.push(`root optionalDependencies: unexpected ${name}`)
  }
  return errors
}

function addonsIn(files) {
  return [...files.keys()].filter((file) => file.endsWith('.node'))
}

// The `os`/`cpu`/`libc` a platform package must declare, derived from its ABI triple. npm picks an optional
// dependency by these fields, so a musl tarball claiming glibc installs on the wrong platform silently.
export function platformFields(abi) {
  const [os, cpu, tag] = abi.split('-')
  const fields = { os: [os], cpu: [cpu] }
  if (os === 'linux' && (tag === 'gnu' || tag === 'musl')) fields.libc = [tag === 'gnu' ? 'glibc' : tag]
  return fields
}

function checkFields(name, entry, abi) {
  const errors = []
  const want = platformFields(abi)
  for (const field of ['os', 'cpu', 'libc']) {
    const got = entry.manifest[field]
    // `@napi-rs/cli` writes `os` and `cpu` only; a `libc` it does not write must stay absent, and one that is
    // there must still be the right one, so a hand-edited package cannot claim the wrong libc.
    if (got === undefined && field === 'libc') continue
    if (!want[field]) {
      if (got !== undefined) errors.push(`${name}: ${field} ${JSON.stringify(got)} on a platform that has none`)
      continue
    }
    if (JSON.stringify(got) !== JSON.stringify(want[field])) {
      errors.push(`${name}: ${field} ${JSON.stringify(got)} != ${JSON.stringify(want[field])}`)
    }
  }
  return errors
}

function checkPlatform(platform, entry, version, artifactsDir) {
  const errors = []
  const { package: name, binary } = platform
  const expected = `package/${binary}`
  if (entry.manifest.version !== version) {
    errors.push(`${name}: version ${entry.manifest.version} != ${version}`)
  }
  errors.push(...checkFields(name, entry, platform.abi))
  const addons = addonsIn(entry.files)
  if (!entry.files.has(expected)) {
    errors.push(`${name}: missing ${expected} (addons: ${addons.join(', ') || 'none'})`)
  }
  for (const addon of addons) {
    if (addon !== expected) errors.push(`${name}: unexpected addon ${addon}`)
  }
  const artifact = path.join(artifactsDir ?? '', binary)
  if (artifactsDir && entry.files.has(expected)) {
    if (!fs.existsSync(artifact)) errors.push(`${name}: no build artifact ${artifact}`)
    else if (sha256(entry.files.get(expected)) !== sha256(fs.readFileSync(artifact))) {
      errors.push(`${name}: ${binary} bytes differ from ${artifact}`)
    }
  }
  return errors
}

export function checkRelease(packDir, { artifactsDir } = {}) {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  const platforms = expectedPlatforms(manifest)
  const { packages, errors } = readPackages(packDir)
  if (!packages.has(manifest.name)) {
    errors.push(`no root package tarball for ${manifest.name} in ${packDir}`)
    return errors
  }
  const packed = packages.get(manifest.name)
  errors.push(...checkOptionalDependencies(packed.manifest, platforms, manifest.version))
  // The root package must install everywhere: a stray platform field would hide it from most machines.
  for (const field of ['os', 'cpu', 'libc']) {
    if (packed.manifest[field] !== undefined) errors.push(`root package.json: unexpected ${field}`)
  }
  for (const [abi, platform] of platforms) {
    const entry = packages.get(platform.package)
    if (!entry) errors.push(`missing ${platform.package} tarball (${abi})`)
    else errors.push(...checkPlatform(platform, entry, manifest.version, artifactsDir))
  }
  const wanted = new Set([manifest.name, ...[...platforms.values()].map((platform) => platform.package)])
  for (const name of packages.keys()) {
    if (!wanted.has(name)) errors.push(`unexpected package tarball ${name}`)
  }
  const loose = addonsIn(packed.files)
  for (const addon of loose) errors.push(`${manifest.name}: packed a loose addon ${addon}`)
  return errors
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [packDir = 'pack'] = process.argv.slice(2)
  const at = process.argv.indexOf('--artifacts')
  const errors = checkRelease(packDir, { artifactsDir: at === -1 ? undefined : process.argv[at + 1] })
  for (const error of errors) console.error(`FAIL ${error}`)
  if (errors.length) process.exit(1)
  const count = fs.readdirSync(packDir).filter((file) => file.endsWith('.tgz')).length
  console.log(`ok ${packDir}: ${count} tarballs, root optionalDependencies and platform addons match the build`)
}
