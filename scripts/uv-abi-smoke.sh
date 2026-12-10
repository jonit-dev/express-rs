#!/usr/bin/env bash
# PRD-RX-21 AC-1: one glibc .node, built once, serves a hello request on the libuv lane under Node 22, 24 and 26;
# one musl .node (built in rust:1.96-alpine) does the same in node:22-alpine and node:24-alpine.
# The addon calls uv_* symbols exported by the node binary, so this is the check that they resolve on every version.
# Every target runs; a failure prints its exact error and the script exits 1 at the end.
# Env: NODE22 / NODE24 / NODE26 (node binaries, default: nvm's), SKIP_MUSL=1, MUSL_NODE (prebuilt musl .node).
set -uo pipefail
cd "$(dirname "$0")/.."
ROOT=$PWD
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
FAIL=0

# shellcheck disable=SC1091
source ~/.nvm/nvm.sh >/dev/null
nodebin() { nvm which "$1" 2>/dev/null; }
NODE22=${NODE22:-$(nodebin 22)}; NODE24=${NODE24:-$(nodebin 24)}; NODE26=${NODE26:-$(nodebin 26)}

# One app dir: lib/ + loader + the .node, node_modules from the repo. The test-only lane switch is set by the probe.
APP=$TMP/app; mkdir -p "$APP"
cp -r lib index.js package.json "$APP"/
cat >"$APP/probe.cjs" <<'JS'
const assert = require('node:assert')
const express = require('./lib/express.js')
const app = express()
app[Symbol.for('express-rs.uvLane')] = true // the test-only lane switch
app.get('/users/:id', (req, res) => res.json({ id: req.params.id, q: req.query.q }))
const server = app.listen(0, '127.0.0.1', async () => {
  try {
    assert.equal(server._native.constructor.name, 'UvServer', 'not on the uv lane')
    const res = await fetch(`http://127.0.0.1:${server.address().port}/users/7?q=a`)
    assert.deepStrictEqual([res.status, await res.json()], [200, { id: '7', q: 'a' }])
    const libc = process.report.getReport().header.glibcVersionRuntime ? 'glibc' : 'musl'
    console.log(`ok node ${process.version} ${libc} served 200 on the uv lane`)
    server.close()
  } catch (e) {
    console.error(`FAIL node ${process.version}: ${e.stack}`)
    process.exit(1)
  }
})
JS

# Release build, once. Exactly one glibc .node lands in $TMP/build.
echo "building the glibc .node (release, Node 24 toolchain)..." >&2
nvm use 24 >/dev/null && npx napi build --platform --release --output-dir "$TMP/build" >&2 || { echo "FAIL build"; exit 1; }
cp "$TMP"/build/express-rs.linux-x64-gnu.node "$APP"/
ln -s "$ROOT/node_modules" "$APP/node_modules"
ls -l "$APP"/express-rs.linux-x64-gnu.node >&2

for v in 22 24 26; do
  bin=NODE$v; bin=${!bin}
  [ -x "$bin" ] || { echo "FAIL node $v: not installed (nvm install $v)"; FAIL=1; continue; }
  (cd "$APP" && timeout 30 "$bin" probe.cjs) || { echo "FAIL node $v glibc (exit $?)"; FAIL=1; }
done

if [ "${SKIP_MUSL:-}" != 1 ]; then
  if [ -z "${MUSL_NODE:-}" ]; then
    echo "building the musl .node in rust:1.96-alpine (release)..." >&2
    mkdir -p "$TMP/musl"
    docker run --rm -v "$PWD":/w:ro -v "$TMP/musl":/out rust:1.96-alpine sh -c '
      apk add --no-cache musl-dev gcc >/dev/null &&
      CARGO_TARGET_DIR=/out/target RUSTFLAGS="-C target-feature=-crt-static" cargo build --release --locked --manifest-path /w/Cargo.toml >&2 &&
      cp /out/target/release/libexpress_rs.so /out/express-rs.linux-x64-musl.node &&
      rm -rf /out/target && chown -R '"$(id -u):$(id -g)"' /out' || { echo "FAIL musl build"; FAIL=1; }
    MUSL_NODE=$TMP/musl/express-rs.linux-x64-musl.node
  fi
  if [ -f "$MUSL_NODE" ]; then
    cp "$MUSL_NODE" "$APP"/express-rs.linux-x64-musl.node
    for img in node:22-alpine node:24-alpine; do
      docker run --rm -v "$APP":/app:ro -v "$ROOT/node_modules":/app/node_modules:ro -w /app "$img" timeout 30 node probe.cjs \
        || { echo "FAIL $img musl (exit $?)"; FAIL=1; }
    done
  fi
fi

[ "$FAIL" = 0 ] && echo "uv-abi-smoke: every target served" || echo "uv-abi-smoke: FAILURES above"
exit "$FAIL"
