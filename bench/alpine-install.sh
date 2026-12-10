#!/usr/bin/env bash
# RX-13 AC-4: in node:22-alpine (no Rust toolchain), time `npm i` of the packed express-rs tarballs from a warm
# offline cache, serve one request, then try fulmine.js in the same container (no git, then with git).
# The musl .node is built in a rust:alpine container into its own dir; the glibc .node is never touched.
# Env: MUSL_NODE (prebuilt express-rs.linux-x64-musl.node, skips the build), IMAGE (node:22-alpine).
set -euo pipefail
cd "$(dirname "$0")/.."
IMAGE=${IMAGE:-node:22-alpine}
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/pk" "$TMP/plat" "$TMP/musl"

if [ -z "${MUSL_NODE:-}" ]; then
  echo "building the musl binary in rust:1.96-alpine (release)..." >&2
  docker run --rm -v "$PWD":/w:ro -v "$TMP/musl":/out rust:1.96-alpine sh -c '
    apk add --no-cache musl-dev gcc >/dev/null &&
    CARGO_TARGET_DIR=/out/target RUSTFLAGS="-C target-feature=-crt-static" cargo build --release --locked --manifest-path /w/Cargo.toml >&2 &&
    cp /out/target/release/libexpress_rs.so /out/express-rs.linux-x64-musl.node &&
    rm -rf /out/target && chown -R '"$(id -u):$(id -g)"' /out'
  MUSL_NODE=$TMP/musl/express-rs.linux-x64-musl.node
fi

# Two tarballs, as a published install resolves them: the package and its musl binary package.
npm pack --silent --pack-destination "$TMP/pk" >/dev/null
cp "$MUSL_NODE" "$TMP/plat/express-rs.linux-x64-musl.node"
VERSION=$(node -p "require('./package.json').version")
cat >"$TMP/plat/package.json" <<JSON
{"name":"express-rs-linux-x64-musl","version":"$VERSION","main":"express-rs.linux-x64-musl.node","files":["express-rs.linux-x64-musl.node"],"os":["linux"],"cpu":["x64"],"libc":["musl"]}
JSON
(cd "$TMP/plat" && npm pack --silent --pack-destination "$TMP/pk" >/dev/null)

cat >"$TMP/drive.mjs" <<'JS'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'

const sh = (cmd, cwd = '/') => {
  const t = Date.now()
  const r = spawnSync('sh', ['-c', cmd], { cwd, encoding: 'utf8' })
  const lines = `${r.stdout}${r.stderr}`.trim().split('\n')
  const errors = lines.filter((l) => /error|enoent|not found/i.test(l))
  const tail = (errors.length ? errors : lines).slice(0, 3).join(' | ')
  return { ms: Date.now() - t, code: r.status, tail }
}
const fresh = (dir) => {
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  sh('npm init -y', dir)
}
const serve = (pkg) =>
  `node -e "const express=require('${pkg}');const app=express();app.get('/u/:id',(q,r)=>r.json({id:q.params.id}));` +
  `const s=app.listen(0,'127.0.0.1',async()=>{const r=await fetch('http://127.0.0.1:'+s.address().port+'/u/7');` +
  `console.log(r.status,await r.text());process.exit(0)})"`
const flags = '--no-audit --no-fund'
const tgz = '/pk/express-rs-0*.tgz /pk/express-rs-linux-x64-musl-*.tgz'

fresh('/a')
const warm = sh(`npm i ${flags} ${tgz}`, '/a') // fills the npm cache (network)
fresh('/a')
const install = sh(`npm i --offline ${flags} ${tgz}`, '/a') // the timed run
const request = sh(serve('express-rs'), '/a')
fresh('/f')
const fulmineNoGit = sh(`npm i ${flags} fulmine.js@5.34.4`, '/f')
sh('apk add --no-cache git')
fresh('/f')
const fulmineGit = sh(`npm i ${flags} fulmine.js@5.34.4`, '/f')
const fulmineLoad = sh(`node -e "require('fulmine.js')"`, '/f')
const fulmineRequest = sh(serve('fulmine.js'), '/f')
const node = sh('node -v && npm -v && uname -m').tail
console.log(JSON.stringify({ node, warm, install, request, fulmineNoGit, fulmineGit, fulmineLoad, fulmineRequest }))
JS

docker run --rm -v "$TMP/pk":/pk:ro -v "$TMP/drive.mjs":/drive.mjs:ro "$IMAGE" node /drive.mjs >"$TMP/out.json"

node - "$TMP/out.json" "$IMAGE" "$(du -k "$TMP/pk"/*.tgz | awk '{s+=$1} END {print s}')" <<'JS'
const [file, image, tgzKb] = process.argv.slice(2)
const r = JSON.parse(require('node:fs').readFileSync(file, 'utf8').trim().split('\n').at(-1))
const ok = (x) => (x.code === 0 ? 'ok' : `exit ${x.code}`)
const goal = r.install.code === 0 && r.install.ms < 5000 && r.request.code === 0
console.log(`${image}, ${r.node.replaceAll('\n', ' ')}, tarballs ${tgzKb} KiB, LANE=${process.env.LANE ?? 'tokio'}\n`)
console.log('| Step | Result | Wall (ms) | Detail |\n|---|---|---|---|')
console.log(`| express-rs \`npm i\` (offline, warm cache) | ${ok(r.install)} ${goal ? '(pass, <5 s)' : '(fail)'} | ${r.install.ms} | ${r.install.tail} |`)
console.log(`| express-rs one request | ${ok(r.request)} | ${r.request.ms} | ${r.request.tail} |`)
console.log(`| fulmine.js \`npm i\`, no git | ${ok(r.fulmineNoGit)} | ${r.fulmineNoGit.ms} | ${r.fulmineNoGit.tail} |`)
console.log(`| fulmine.js \`npm i\`, git added | ${ok(r.fulmineGit)} | ${r.fulmineGit.ms} | ${r.fulmineGit.tail} |`)
console.log(`| fulmine.js \`require\` | ${ok(r.fulmineLoad)} | ${r.fulmineLoad.ms} | ${r.fulmineLoad.tail} |`)
console.log(`| fulmine.js one request | ${ok(r.fulmineRequest)} | ${r.fulmineRequest.ms} | ${r.fulmineRequest.tail} |`)
require('./bench/result.js').writeResult('alpine-install', 'bench/alpine-install.sh', {
  image, tarballKb: Number(tgzKb), lane: process.env.LANE ?? 'tokio', pass: goal, steps: r,
})
JS
