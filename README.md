# express-rs

**Express 5 replacement for Node.js powered by a Rust core.**

Drop-in for `express@5.3.0`: change the require, keep the app.

```js
const express = require('express-rs') // was: require('express')
```

## Install

```sh
npm install express-rs
```

> Not published yet: there is no npm release and no prebuilt binary on the registry. Today you build from source
> (Rust 1.96, Node 24): `npm ci && npm run build`. The release workflow and the packed-install smoke test exist
> ([PRD-RX-05](docs/PRDs/PRD-RX-05-packaging-ci-launch.md)); the first publish waits for a pre-release tag.

## Use

```js
const express = require('express-rs')

const app = express()
app.get('/hello/:name', (req, res) => res.json({ hello: req.params.name }))

// A real app calls app.listen(3000). This sample uses port 0, asks once and closes.
const server = app.listen(0, async () => {
  const res = await fetch(`http://127.0.0.1:${server.address().port}/hello/world`)
  console.log(res.status, await res.json())
  server.close()
})
```

A Rust server (`hyper` + `tokio`, bridged to V8 with `napi` v3) owns the sockets and HTTP parsing.
Your routes, middleware and error handlers run unchanged on Express 5's own router and helpers.

## What runs in Rust and what runs as real Express

| Part                                                       | Where it runs                                                                                                     |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Sockets, HTTP/1.1 parsing, keep-alive, timeouts, SSE       | Rust                                                                                                              |
| `express.static` (plain files up to 1 MiB)                 | Rust, when it is the leading run of middleware; ranges, directories, dot files and big files go to `serve-static` |
| `cors()` preflight                                         | Rust (headers come from the real `cors` package, replayed)                                                        |
| `compression()` (gzip, brotli)                             | Rust on the full body                                                                                             |
| `express.json()` / `express.urlencoded()`                  | Rust buffers the body, V8 parses it with the real `body-parser`                                                   |
| Router, `req`/`res` helpers, your handlers, error handlers | Real Express 5 on V8                                                                                              |

Use the natives from the package, not from `express`, `cors` or `compression`:

```js
const express = require('express-rs')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'express-rs-readme-'))
fs.writeFileSync(path.join(dir, 'hello.txt'), 'hello from a static file')

const app = express()
app.use(express.cors())
app.use(express.compression())
app.use(express.static(dir))
app.use(express.json())
app.post('/echo', (req, res) => res.json(req.body))

const server = app.listen(0, async () => {
  const base = `http://127.0.0.1:${server.address().port}`
  const file = await fetch(`${base}/hello.txt`)
  const echo = await fetch(`${base}/echo`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ok: true }),
  })
  console.log(file.status, await file.text(), echo.status, await echo.json())
  server.close()
  fs.rmSync(dir, { recursive: true })
})
```

A native layer only runs in Rust while it sits in front of every JS layer. After a JS layer it runs as the real middleware.

## Compatibility

- **Express test suite:** the vendored Express 5.3.0 suite passes **1259 of 1261** (99.8%) with `node scripts/compat-report.mjs`.
  Real Express under the same harness also scores 1259: the 2 misses are `req.ip` tests that read a client socket address
  that `supertest` exposes only for its own servers. Evidence: [PRD-RX-04](docs/PRDs/done/PRD-RX-04-express-test-suite-grind.md).
- **Known differences from Node and Express** (each is recorded in a PRD decision):
  - hyper never sends `Content-Length: 0` on a `204` response (RFC 9110 section 8.6). Node and Express do.
  - On `headersTimeout`, and on `requestTimeout` for a body that JS streams, the connection drops. Node first writes `408`.
  - `requestTimeout` counts from the start of the request handler, not from the first head byte.
  - `server.setTimeout()` does nothing. Node's default socket timeout is 0 as well.
  - A write in the same tick as `end()` goes out as one body with `Content-Length`. Node would send it chunked.
  - A JS response built with `res.write` and no `Content-Length`, under the compression threshold, stays uncompressed.
- **Types:** `import express from 'express-rs'` types like `express`. The package re-exports `@types/express`.
- **AsyncLocalStorage and tracing:** a store active in a middleware, or when `listen()` ran, is visible in later middleware
  and in `req`/`res` events. The `http.server.*` `diagnostics_channel` messages are published while something subscribes.
- **supertest:** `supertest(app)` runs the app on Node `http` with Express's own `req`/`res`. It tests your routes and
  middleware, not the Rust path. `supertest(app.listen(0))` tests the Rust path.

## Supported platforms

Seven release targets are built by `.github/workflows/release.yml`:
`linux-x64-gnu`, `linux-x64-musl`, `linux-arm64-gnu`, `linux-arm64-musl`, `darwin-arm64`, `darwin-x64`, `win32-x64-msvc`.
Node 20.3 or newer. Prebuilt binaries are **not yet published**. Only `linux-x64-gnu` has run end to end so far
(build, test suites, and a packed install in `node:24-slim`). The other six targets and the Windows lane have
not run on GitHub yet.

## Benchmarks

Measured 2026-12-10 (UTC; the run is named 2026-12-09 in the PRDs) at commit `bed6917`, working tree dirty, Tokio lane.
CPU: AMD Ryzen 9 5900X 12-Core Processor (24 threads), load 7.2, Node v24.22.1.
Load: `oha -c 100 -z 10s -w` after a `-c 50 -z 2s` warm-up, median of 3 interleaved runs, one process per server.
`fulmine.js` is 5.34.4. Raw data: [`bench/results/20261210-060703-workloads-bed6917.json`](bench/results/20261210-060703-workloads-bed6917.json).
Reproduce with `npm run build && npm run bench` (needs `oha`).

| Workload (requests per second)                          | `express@5.3.0` | express-rs | `fulmine.js` | express-rs vs express | express-rs vs fulmine |
| ------------------------------------------------------- | --------------- | ---------- | ------------ | --------------------- | --------------------- |
| `hello` (`GET /users/:id?q=x`, `res.json`)              | 21,766          | 44,820     | 93,311       | ✅ 2.06x              | ❌ 0.48x              |
| `routes-1000` (1,000 routes, late one hit)              | 5,713           | 28,672     | 64,352       | ✅ 5.02x              | ❌ 0.45x              |
| `realistic-stack` (helmet, cors, cookies, json, morgan) | 11,602          | 11,669     | 24,712       | ⚠️ 1.01x              | ❌ 0.47x              |
| `static-br` (static file, `accept-encoding: br`)        | 9,874           | 74,066     | 15,387       | ✅ 7.50x              | ✅ 4.81x              |
| `static-gzip` (same file, gzip)                         | 9,747           | 73,647     | 22,050       | ✅ 7.56x              | ✅ 3.34x              |
| `json-post@4c` (POST + schema check, 4 cores pinned)    | 17,098          | 28,792     | 59,999       | ✅ 1.68x              | ❌ 0.48x              |
| `json-post@1c` (same, 1 core pinned)                    | 17,111          | 16,473     | 56,222       | ❌ 0.96x              | ❌ 0.29x              |

> **PLACEHOLDER: 1-core rows refreshed after RX-22** (libuv lane). The `json-post@1c` row above is the Tokio lane, which pays a thread hop per JS request.

Other rows from the same run, all against us today:

- **Equal cores (4):** `fulmine.js` with `cluster: 4` serves 201,106 rps in 398 MiB. express-rs, one process on 4 cores, serves 27,582 rps in 158 MiB.
- **10,000 held SSE streams, RSS:** `express` 261 MiB, express-rs 367 MiB, `fulmine.js` 110 MiB.
- **Alpine install** (`node:22-alpine`, offline warm cache): express-rs `npm i` takes 964 ms and serves a request.
  `fulmine.js` needs `git` to install and cannot serve on musl.

On routes that your JS handles, expect 0.96x to 5x `express` and 0.3x to 0.5x of `fulmine.js` today.
The gap to `fulmine.js` is the thread hop between Rust and Node. Order of work: [`docs/PRDs/ROADMAP.md`](docs/PRDs/ROADMAP.md).
Design: [`docs/architecture.md`](docs/architecture.md). Requirements: [`docs/functional-requirements.md`](docs/functional-requirements.md).

## Limitations

- No TLS and no HTTP/2 yet (planned: [RX-12](docs/PRDs/PRD-RX-12-native-tls-http2.md)). Put a reverse proxy in front for HTTPS.
- No WebSockets yet (planned: [RX-18](docs/PRDs/PRD-RX-18-websockets.md)). SSE works.
- Not on npm yet (see Install).
- Windows (`win32-x64-msvc`) is a release target but has no CI run yet. The libuv lane under test (RX-21/RX-22) is unix-only.
