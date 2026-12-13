#!/usr/bin/env node
// PRD-RX-57 Phase 2: assemble the release tarballs from built artifacts without publishing, then
// install the root tarball alone in a clean consumer and prove which platform binary served a request.
//   pack  --artifacts <dir> --out <dir>   create-npm-dirs + artifacts + eight npm packs
//   smoke --pack <dir> --abi <abi>        root tarball only, candidates served from a job-local registry
import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseTriple } from '@napi-rs/cli'
import { readTarball } from './check-packed-release.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const shell = process.platform === 'win32'
const platformPackage = (abi) => `${manifest.name}-${abi}`
const platformBinary = (abi) => `${manifest.napi.binaryName}.${abi}.node`
const abisOf = () => manifest.napi.targets.map((target) => parseTriple(target).platformArchABI)

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: root, encoding: 'utf8', shell, ...options })
  if (result.status !== 0)
    throw new Error(`${command} ${args.join(' ')} exited ${result.status}\n${result.stdout}${result.stderr}`)
  return result.stdout
}

function napi(args) {
  const cli = path.join(root, 'node_modules', '@napi-rs/cli', 'dist', 'cli.js')
  return run(process.execPath, [cli, ...args])
}

// Async, so the job-local registry can answer while npm runs.
function runAsync(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { shell, stdio: ['ignore', 'pipe', 'pipe'], ...options })
    let output = ''
    child.stdout.on('data', (chunk) => {
      output += chunk
    })
    child.stderr.on('data', (chunk) => {
      output += chunk
    })
    child.on('error', reject)
    child.on('close', (code) =>
      code === 0 ? resolve(output) : reject(new Error(`${command} ${args.join(' ')} exited ${code}\n${output}`)),
    )
  })
}

function packOne(dir, outDir) {
  const packed = JSON.parse(run('npm', ['pack', '--json', '--pack-destination', outDir], { cwd: dir }))
  for (const pkg of packed) console.log(`packed ${pkg.name}@${pkg.version} ${pkg.filename}`)
}

function pack(artifactsDir, outDir) {
  const work = fs.mkdtempSync(path.join(root, '.packed-'))
  fs.mkdirSync(outDir, { recursive: true })
  try {
    const npmDir = path.join(work, 'npm')
    const staging = path.join(work, 'root')
    napi(['create-npm-dirs', '--npm-dir', npmDir])
    napi(['artifacts', '--output-dir', path.resolve(artifactsDir), '--npm-dir', npmDir])
    fs.mkdirSync(staging)
    const optionalDependencies = Object.fromEntries(abisOf().map((abi) => [platformPackage(abi), manifest.version]))
    fs.writeFileSync(
      path.join(staging, 'package.json'),
      `${JSON.stringify({ ...manifest, optionalDependencies }, null, 2)}\n`,
    )
    const extra = ['README.md', 'LICENSE'].filter((file) => fs.existsSync(path.join(root, file)))
    for (const entry of [...manifest.files, ...extra]) {
      fs.cpSync(path.join(root, entry), path.join(staging, entry), { recursive: true })
    }
    packOne(staging, outDir)
    for (const abi of abisOf()) packOne(path.join(npmDir, abi), outDir)
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
}

// Every tarball in the pack dir keyed by the package name inside it.
export function readPack(packDir) {
  const packages = new Map()
  for (const file of fs.readdirSync(packDir).filter((entry) => entry.endsWith('.tgz'))) {
    const full = path.join(packDir, file)
    const manifest = JSON.parse(readTarball(full).get('package/package.json').toString('utf8'))
    packages.set(manifest.name, { file: full, manifest })
  }
  return packages
}

function send(res, status, headers, body) {
  res.writeHead(status, headers)
  res.end(body)
}

// The candidate platform packages only exist on the wire here: npm resolves and filters them by os,
// cpu and libc exactly as it does against the public registry. Everything else is proxied.
export function startRegistry(packages) {
  const server = http.createServer((req, res) => route(req, res, packages, server.address().port))
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () =>
      resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() }),
    )
  })
}

function route(req, res, packages, port) {
  const url = new URL(req.url, 'http://127.0.0.1')
  const local = packages.get(decodeURIComponent(url.pathname.slice(1)))
  if (local) return sendMetadata(res, local, port)
  const tarball = [...packages.values()].find((entry) => url.pathname === tarballPath(entry))
  if (tarball) return sendFile(res, tarball.file)
  return proxy(req, res)
}

function tarballPath({ manifest: pkg }) {
  return `/-/${pkg.name}-${pkg.version}.tgz`
}

function sendMetadata(res, entry, port) {
  const pkg = entry.manifest
  const dist = { tarball: `http://127.0.0.1:${port}${tarballPath(entry)}`, shasum: sha1(entry.file) }
  const body = JSON.stringify({
    name: pkg.name,
    'dist-tags': { latest: pkg.version },
    versions: { [pkg.version]: { ...pkg, dist } },
  })
  send(res, 200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }, body)
}

function sha1(file) {
  return crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex')
}

function sendFile(res, file) {
  const body = fs.readFileSync(file)
  send(res, 200, { 'content-type': 'application/octet-stream', 'content-length': body.length }, body)
}

function proxy(req, res) {
  const upstream = https.request(
    {
      host: 'registry.npmjs.org',
      path: req.url,
      method: req.method,
      timeout: 20_000,
      headers: { accept: req.headers.accept ?? '*/*' },
    },
    (answer) => {
      res.writeHead(answer.statusCode, answer.headers)
      answer.pipe(res)
    },
  )
  upstream.on('timeout', () => upstream.destroy(new Error(`registry.npmjs.org timed out for ${req.url}`)))
  upstream.on('error', (error) => send(res, 502, { 'content-type': 'text/plain' }, String(error)))
  req.pipe(upstream)
}

const consumerCheck = `const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const { PKG, BINARY, SHA, OTHERS } = process.env
const resolved = require.resolve(PKG)
assert.equal(require(PKG + '/package.json').version, process.env.VERSION)
assert.equal(require('node:path').basename(resolved), BINARY)
assert.equal(crypto.createHash('sha256').update(fs.readFileSync(resolved)).digest('hex'), SHA)
for (const other of JSON.parse(OTHERS)) assert.throws(() => require.resolve(other), other + ' was installed')
const express = require('express-rs')
const app = express()
app.get('/items/:id', (req, res) => res.json({ id: req.params.id, ok: true }))
const server = app.listen(0, '127.0.0.1', async () => {
  const answer = await fetch('http://127.0.0.1:' + server.address().port + '/items/7')
  assert.deepEqual([answer.status, await answer.json()], [200, { id: '7', ok: true }])
  console.log('ok ' + PKG + ' loaded ' + resolved + ' sha256 ' + SHA + ', served 200 with the expected JSON')
  server.close()
})
`

async function smoke(packDir, abi) {
  const packages = readPack(packDir)
  const target = packages.get(platformPackage(abi))
  const base = packages.get(manifest.name)
  if (!base) throw new Error(`no ${manifest.name} tarball in ${packDir}`)
  if (!target)
    throw new Error(`no ${platformPackage(abi)} tarball in ${packDir}: automatic selection has nothing to install`)
  const binary = readTarball(target.file).get(`package/${platformBinary(abi)}`)
  if (!binary) throw new Error(`${platformPackage(abi)} has no package/${platformBinary(abi)}`)
  const registry = await startRegistry(packages)
  const consumer = fs.mkdtempSync(path.join(os.tmpdir(), 'express-rs-consumer-'))
  try {
    fs.writeFileSync(path.join(consumer, 'package.json'), `${JSON.stringify({ name: 'consumer', private: true })}\n`)
    await runAsync(
      'npm',
      [
        'install',
        base.file,
        '--registry',
        registry.url,
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        '--cache',
        path.join(consumer, '.npm'),
      ],
      { cwd: consumer },
    )
    fs.writeFileSync(path.join(consumer, 'check.cjs'), consumerCheck)
    const others = abisOf()
      .filter((other) => other !== abi)
      .map(platformPackage)
    const output = await runAsync(process.execPath, ['check.cjs'], {
      cwd: consumer,
      env: {
        ...process.env,
        PKG: platformPackage(abi),
        BINARY: platformBinary(abi),
        VERSION: manifest.version,
        SHA: crypto.createHash('sha256').update(binary).digest('hex'),
        OTHERS: JSON.stringify(others),
      },
    })
    console.log(output.trim())
  } finally {
    registry.close()
    fs.rmSync(consumer, { recursive: true, force: true })
  }
}

function option(name) {
  const at = process.argv.indexOf(`--${name}`)
  return at === -1 ? null : process.argv[at + 1]
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const [command] = process.argv.slice(2)
  const abi = option('abi')
  if (command === 'pack') pack(path.resolve(option('artifacts') ?? 'artifacts'), path.resolve(option('out') ?? 'pack'))
  else if (command === 'smoke' && abi) await smoke(path.resolve(option('pack') ?? 'pack'), abi)
  else {
    console.error('usage: packed-install.mjs pack --artifacts <dir> --out <dir> | smoke --pack <dir> --abi <abi>')
    process.exit(1)
  }
}
