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

## Multi-core: opt-in worker isolates

`app.listen(port, { workers: 4 })` (or `workers: 'auto'`, one per available core) serves one port from several V8 isolates in
one process. The main thread is one isolate; the others are `worker_threads` that run your entry file again. Each isolate binds
the port with `SO_REUSEPORT`, so the kernel spreads new connections over them. All isolates share one Rust Tokio pool, so memory
stays below one process per core (`node:cluster`).

```javascript
// server.js: runs in every isolate, so keep it stateless.
const server = app.listen(3000, { workers: 4 }, () => console.log('listening')) // the callback runs in each isolate
process.on('SIGTERM', () => server.close()) // main thread: every worker stops accepting, drains, then exits
```

- The app must hold no state that needs to be shared: sessions in memory, counters and database pools exist once per isolate.
- Default `app.listen(port)` is unchanged: one isolate.
- `server.close()` on the main thread closes all isolates; the process exits by itself after the drain.
- A worker that crashes makes the main server emit `'error'`.
- Not supported yet: TLS with `workers` (throws). Windows has no `SO_REUSEPORT`: it warns and serves from one isolate.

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

## Opt-in native middleware

Three express-rs-only factories. They do nothing until you call them. Real Express has no equivalent, so an app that uses them no longer runs on `express`.

- `express.rateLimit({ windowMs, limit, key })` counts requests per window and answers 429 with `express-rate-limit`'s `RateLimit-*` headers (draft-6). `key: 'ip'` (default) is checked in Rust with no JS call when the layer leads the stack and `trust proxy` is off. A `key` function runs in JS.
- `express.cache({ ttlMs, vary })` stores 200 replies to `GET` and serves repeats from Rust with no JS call (when the layer leads the stack). It skips replies that say `no-store`, `no-cache` or `private`, set a cookie, or vary on a header not in `vary`. A request with `Authorization` or `Cookie` is not served from it (list `cookie` in `vary` to cache per cookie). Put it before the rate limit to serve hits from Rust; behind the limiter it stays in JS so every hit is counted.
- `express.multipart({ dest })` parses `multipart/form-data` in Rust and writes each file to `dest` as it arrives, so memory stays flat for any upload size. `req.body` and `req.files` have multer's shape. `express.multipart({ onFile(file, stream) {} })` hands each file part to your function as a stream instead (for S3 and similar).

State of the rate limit and the cache lives in the process. In a cluster, each process limits and caches on its own, like the default memory store of `express-rate-limit`.

```js
const express = require('express-rs')
const os = require('node:os')

const app = express()
app.use(express.rateLimit({ windowMs: 60_000, limit: 100 }))
app.use(express.cache({ ttlMs: 5_000 }))
app.get('/time', (req, res) => res.json({ now: Date.now() }))
app.post('/upload', express.multipart({ dest: os.tmpdir() }), (req, res) => res.json(req.files.length))

const server = app.listen(0, async () => {
  const base = `http://127.0.0.1:${server.address().port}`
  const [a, b] = [await (await fetch(`${base}/time`)).text(), await (await fetch(`${base}/time`)).text()]
  console.log(a === b ? 'second reply came from the cache' : 'not cached')
  server.close()
})
```

## Compatibility

- **Express test suite:** the vendored Express 5.3.0 suite passes **1261 of 1261** (100%) with `node scripts/compat-report.mjs`, on the default lane and with `LANE=uv`.
  Real Express passes 1261 under the same harness (`TARGET=express`). Two `req.ip` tests read `test._server.address()`; the harness
  now exposes it. Evidence: [PRD-RX-36](docs/PRDs/PRD-RX-36-express-compat-req-ip.md).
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
- **`app.inject()`:** `await app.inject(opts)` dispatches through the app in memory without opening a port (`light-my-request`).
  Native Rust fast paths (`express.static`, `cors` preflight, `compression`) do not run without the Rust server; `inject()` runs their JS fallbacks.

## Supported platforms

Seven release targets are built by `.github/workflows/release.yml`:
`linux-x64-gnu`, `linux-x64-musl`, `linux-arm64-gnu`, `linux-arm64-musl`, `darwin-arm64`, `darwin-x64`, `win32-x64-msvc`.
Node 20.3 or newer. Prebuilt binaries are **not yet published**. Only `linux-x64-gnu` has run end to end so far
(build, test suites, and a packed install in `node:24-slim`). The other six targets and the Windows lane have
not run on GitHub yet.

## Benchmarks

Measured 2026-12-10 (UTC) at commit `ba4ab74`, working tree dirty, `auto` lane (libuv lane on 1 core without native static/compression; Tokio lane otherwise).
CPU: AMD Ryzen 9 5900X 12-Core Processor (24 threads), load 7.8, Node v24.22.1.
Load: `oha -c 100 -z 10s -w` after a `-c 50 -z 2s` warm-up, median of 3 interleaved runs, one process per server.
`fulmine.js` is 5.34.4. Raw data: [`bench/results/20261210-192711-workloads-ba4ab74.json`](bench/results/20261210-192711-workloads-ba4ab74.json).
Reproduce the quick check with `npm run build && npm run bench` (<=60 s) or the full suite with `npm run bench:full` (needs `oha`).

| Workload (requests per second)                          | `express@5.3.0` | express-rs | `fulmine.js` | express-rs vs express | express-rs vs fulmine |
| ------------------------------------------------------- | --------------- | ---------- | ------------ | --------------------- | --------------------- |
| `hello` (`GET /users/:id?q=x`, `res.json`)              | 24,105          | 61,282     | 97,799       | ✅ 2.54x              | ❌ 0.63x              |
| `routes-1000` (1,000 routes, late one hit)              | 5,824           | 33,285     | 65,531       | ✅ 5.71x              | ❌ 0.51x              |
| `realistic-stack` (helmet, cors, cookies, json, morgan) | 11,447          | 12,432     | 23,435       | ✅ 1.09x              | ❌ 0.53x              |
| `static-br` (static file, `accept-encoding: br`)        | 9,538           | 65,402     | 14,884       | ✅ 6.86x              | ✅ 4.39x              |
| `static-gzip` (same file, gzip)                         | 9,564           | 71,110     | 22,338       | ✅ 7.44x              | ✅ 3.18x              |
| `api` (cors + gzip + 40-item JSON)                      | 9,696           | 28,007     | 19,726       | ✅ 2.89x              | ✅ 1.42x              |
| `json-post@4c` (POST + schema check, 4 cores pinned)    | 16,647          | 30,207     | 57,262       | ✅ 1.81x              | ❌ 0.53x              |
| `json-post@1c` (same, 1 core pinned, libuv lane)        | 15,973          | 19,267     | 56,902       | ✅ 1.21x              | ❌ 0.34x              |

Other rows from the same run:

- **Equal cores (4):** `fulmine.js` with `cluster: 4` serves 183,254 rps in 399 MiB. express-rs, one process on 4 cores, serves 30,862 rps in 270 MiB.
- **10,000 held SSE streams, RSS:** `express` 251 MiB, express-rs 374 MiB, `fulmine.js` 112 MiB.
- **Alpine install** (`node:22-alpine`, offline warm cache): express-rs `npm i` takes 1,146 ms and serves a request.
  `fulmine.js` needs `git` to install and cannot serve on musl.

**100,000 held idle SSE streams, RSS** (own runs, not the run above: 15 s heartbeats, 60 s hold, `ulimit -n 1048576`, 4 loopback source addresses, AMD Ryzen 9 5900X 24 threads, Node v24.22.1, go1.26.3, release build, load 6–28): Go `net/http` 2,146 MiB, `express` 1,661 MiB, `fulmine.js` 432 MiB, express-rs 608–621 MiB on the default lane (Tokio on 24 threads) and 469–471 MiB with the `uv` lane forced (`LANE=uv`, a separate run). Go is measured at `87d19af`, express-rs at `87d19af` and again at `2f0a87f`. Method and per-stream numbers: [`PRD-RX-24`](docs/PRDs/PRD-RX-24-stream-ram-beat-go.md).

On routes that your JS handles, expect 1.09x to 5.71x `express` and 0.34x to 0.63x of `fulmine.js` today (up to 1.42x on CORS + gzip + JSON, and 3.18x–4.39x on native static files).
Order of work: [`docs/PRDs/ROADMAP.md`](docs/PRDs/ROADMAP.md).
Design: [`docs/architecture.md`](docs/architecture.md). Requirements: [`docs/functional-requirements.md`](docs/functional-requirements.md).

## Limitations

- No TLS and no HTTP/2 yet (planned: [RX-12](docs/PRDs/PRD-RX-12-native-tls-http2.md)). Put a reverse proxy in front for HTTPS.
- No WebSockets yet (planned: [RX-18](docs/PRDs/PRD-RX-18-websockets.md)). SSE works.
- Not on npm yet (see Install).
- Windows (`win32-x64-msvc`) is a release target but has no CI run yet. The libuv lane (1-core HTTP/1.1 without native static/compression, RX-21/RX-22) is unix-only; Windows uses the Tokio lane.
