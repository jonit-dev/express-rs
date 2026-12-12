#!/usr/bin/env bash
# PRD-RX-05 AC-2: prove a clean machine with no Rust toolchain can install the packed
# tarballs (main package + this host's platform package) and serve one request.
# Builds the release addon here, packs both packages into a temp dir, installs them in
# `docker run node:24-slim`. Leaves nothing behind; Docker must be running.
set -euo pipefail
cd "$(dirname "$0")/.."

# napi create-npm-dirs only accepts a dir inside the project, so the temp dir lives here and the trap removes it.
tmp=$(mktemp -d -p "$PWD")
trap 'rm -rf "$tmp"' EXIT

# Release build into a temp dir. Exactly one express-rs.<abi>.node lands there; <abi> names the platform package.
npx napi build --platform --release --output-dir "$tmp/build"
node=$(ls "$tmp"/build/express-rs.*.node)
abi=$(basename "$node" .node)
abi=${abi#express-rs.}

# Generated platform package dir (npm/ is not committed), fed with the binary just built.
npx napi create-npm-dirs --npm-dir "$tmp/npm"
cp "$node" "$tmp/npm/$abi/"
mkdir "$tmp/pack"
(cd "$tmp/npm/$abi" && npm pack --pack-destination "$tmp/pack")
npm pack --pack-destination "$tmp/pack"

# The container has no cargo; npm still fetches express, cors and compression from the registry.
docker run --rm -v "$tmp/pack:/pack:ro" -e ABI="$abi" node:24-slim bash -euo pipefail -c '
  [ -z "$(command -v cargo; command -v rustc)" ]
  mkdir /app && cd /app && npm init -y >/dev/null
  npm install /pack/express-rs-[0-9]*.tgz "/pack/express-rs-$ABI-"*.tgz
  cat > app.js <<JS
const assert = require("node:assert")
const express = require("express-rs")
const app = express()
app.get("/", (req, res) => res.json({ ok: true }))
const server = app.listen(0, "127.0.0.1", async () => {
  const res = await fetch("http://127.0.0.1:" + server.address().port + "/")
  assert.deepStrictEqual([res.status, await res.json()], [200, { ok: true }])
  console.log("smoke-install: served 200 {\"ok\":true} from express-rs-$ABI")
  server.close()
})
JS
  node app.js
  npm install cookie-parser@1.4.7 morgan@1.12.1 helmet@9.0.0
  cat > adapters.js <<JS
const assert = require("node:assert/strict")
const express = require("express-rs")
const app = express()
const lines = []
app.use(express.helmet())
app.use(express.cors())
app.use(express.cookieParser())
app.use(express.json())
app.use(express.accessLog("combined", { stream: { write(line) { lines.push(line) } } }))
app.get("/items/:id", (req, res) => res.json({ id: req.params.id, sid: req.cookies.sid }))
const server = app.listen(0, "127.0.0.1", async () => {
  const response = await fetch("http://127.0.0.1:" + server.address().port + "/items/7", {
    headers: { cookie: "sid=abc" }
  })
  assert.deepEqual(await response.json(), { id: "7", sid: "abc" })
  assert.equal(lines.length, 1)
  assert.ok(lines[0].includes("GET /items/7 HTTP/1.1"))
  console.log("smoke-install: parsed a cookie and recorded one access log")
  server.close()
})
JS
  node adapters.js
'
