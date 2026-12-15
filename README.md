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

## Opt-in cookies and access logs

Install `cookie-parser` and `morgan` alongside express-rs. The example also
uses `helmet`. Existing imports of these packages keep their original behavior.

```js
const express = require('express-rs')
const app = express()
app.use(express.helmet())
app.use(express.cors())
app.use(express.cookieParser())
app.use(express.json())
app.use(express.accessLog('combined', { stream: process.stdout }))
app.get('/items/:id', (req, res) => res.json({ id: req.params.id, locale: req.cookies.locale }))
```

The compact path
supports synchronous JSON GET handlers after unsigned cookie parsing and
combined logging to a stream. Helmet, default CORS after Helmet, and the
JSON parser are optional. Custom decoding, secrets, unsupported cookie
encodings, custom log formats, conditional requests and streams retain
the normal middleware chain. With unmodified packages, loading Morgan before the adapter also keeps
its normal logger so previously registered tokens are respected.

### Keep the existing middleware imports

A source checkout includes an optional [dependency patch](patches/stock-middleware.patch)
for `cookie-parser@1.4.7` and `morgan@1.12.1`. It lets the factories
identify eligible middleware without exposing secrets or writing a test log.
The application keeps `cookieParser()` and `morgan('combined', { stream })`.
Secrets, custom decoders, other formats, buffering, `skip` and `immediate`
keep their ordinary behavior.

After `npm ci` in the source checkout, run these commands from its root.

```sh
git apply --check patches/stock-middleware.patch
git apply patches/stock-middleware.patch
npm run build
```

This edits the two installed dependencies. Reinstalling them removes the
edits. To undo them directly, run `git apply -R patches/stock-middleware.patch`.
No install hook applies this file. With untouched packages or a different
copy of either package, the existing imports use the normal middleware chain.

## Constant JSON data: freeze it

Freeze data that never changes (catalogs, config, lookup tables) with plain `Object.freeze` on every level.
No express-rs API is needed, and the same code runs on real Express.

```js
const express = require('express-rs')

const deepFreeze = (v) => {
  if (v !== null && typeof v === 'object') for (const k of Object.keys(v)) deepFreeze(v[k])
  return Object.freeze(v)
}
const catalog = deepFreeze([{ id: 1, name: 'tea', price: 3.5, tags: ['hot'] }])

const app = express()
app.use(express.cookieParser())
app.use(express.accessLog('combined', { stream: { write() {} } }))
app.get('/items/:id', (req, res) => res.json({ id: req.params.id, sid: req.cookies.sid, catalog }))

const server = app.listen(0, async () => {
  const res = await fetch(`http://127.0.0.1:${server.address().port}/items/7`)
  console.log(await res.text())
  server.close()
})
```

- When a deep-frozen value is a direct property of a `res.json({ ... })` reply on the compact path, Rust writes it
  for that reply. V8 skips `JSON.stringify` for it. Nothing is cached: Rust formats every string and number again
  for each reply.
- express-rs checks a frozen value once, the first time it sees it. It must be a plain object or array, frozen on
  every level, with data properties and finite numbers only.
- Anything else uses the normal JS path and sends the same bytes: mutable data, partly frozen data, getters,
  `toJSON` (for example `Date`), class instances, `NaN`, lone surrogates, Node 20.
- `express.snapshot(value)` returns a deep-frozen JSON copy in one call. It is optional.

Measured 2026-12-12, `bench/workloads.sh stack-snapshot` with the cookie and log adapters, `oha -c 100 -z 5s`, Node
24.22.1, ratio vs `fulmine.js` 5.34.4 req/s (ordinary process / four workers):

| Item data                                   |      i7-1360P | Ryzen 9 5900X |
| ------------------------------------------- | ------------: | ------------: |
| Deep-frozen                                 | 3.78x / 2.24x | 6.78x / 2.43x |
| Mutable (the same 40 items)                 | 1.60x / 1.41x | 2.71x / 1.79x |
| Mutable, stock `cookie-parser` and `morgan` | 0.97x / 0.72x | 1.31x / 0.67x |

Mutable data stays near 1.6x because V8's `JSON.stringify` uses about 42% of each worker's CPU, and `fulmine.js`
pays the same cost. The Ryzen ordinary rows ran under background load. Evidence:
[RX-55](docs/PRDs/done/PRD-RX-55-native-cookies-access-logging.md) and
[RX-54](docs/PRDs/PRD-RX-54-compiled-native-middleware-pipeline.md).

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

## Sizing memory

For a memory-constrained service, compare your usual startup command with
`node --max-semi-space-size=8 server.js`. This limits one semi-space of V8's young generation
to 8 MiB. The process also uses memory for the rest of the heap, native code and buffers.
Smaller semi-spaces can increase collection frequency. Measure RSS, throughput and p99
under your own traffic before adopting the setting. See the
[Node 24 middleware measurements](docs/performance-log.md#2026-12-11--rx-39-realistic-stack-rss).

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

Four express-rs-only factories. They do nothing until you call them. Real Express has no equivalent, so an app that uses them no longer runs on `express`.

- `express.rateLimit({ windowMs, limit, key })` counts requests per window and answers 429 with `express-rate-limit`'s `RateLimit-*` headers (draft-6). `key: 'ip'` (default) is checked in Rust with no JS call when the layer leads the stack and `trust proxy` is off. A `key` function runs in JS.
- `express.cache({ ttlMs, vary })` stores 200 replies to `GET` and serves repeats from Rust with no JS call (when the layer leads the stack). It skips replies that say `no-store`, `no-cache` or `private`, set a cookie, or vary on a header not in `vary`. A request with `Authorization` or `Cookie` is not served from it (list `cookie` in `vary` to cache per cookie). Put it before the rate limit to serve hits from Rust; behind the limiter it stays in JS so every hit is counted.
- `express.multipart({ dest })` parses `multipart/form-data` in Rust and writes each file to `dest` as it arrives, so memory stays flat for any upload size. `req.body` and `req.files` have multer's shape. `express.multipart({ onFile(file, stream) {} })` hands each file part to your function as a stream instead (for S3 and similar).
- `express.validate({ body })` checks the JSON body against a JSON Schema 2020-12 subset (`type`, `properties`, `required`, `additionalProperties`, `items`, `enum`, `const`, `minimum`, `maximum`, `minLength`, `maxLength`, `minItems`, `maxItems`) and answers `400` with `{ errors: [{ instancePath, keyword, message }] }`. Mount it after `express.json()` and before the handler: Rust checks the body it already buffered and rejects it before any JS runs. Any other keyword throws at `express.validate()`, and a schema naming a prototype member (`constructor`, `toString`, `__proto__`) does too. Keep the same checks on real Express with Ajv, which decides identically; `test/native/validate-parity.test.mjs` pins 238 schema/body pairs to Ajv.

`express.validate` needs `express.json()` in front of the route to see a body, and a schema with any other keyword throws where you call it, not per request. `test/native/validate-parity.test.mjs` pins 238 schema/body pairs to Ajv, which is what an app keeps using on real Express.

State of the rate limit and the cache lives in the process. In a cluster, each process limits and caches on its own, like the default memory store of `express-rate-limit`.

```js
const express = require('express-rs')
const os = require('node:os')

const app = express()
app.use(express.rateLimit({ windowMs: 60_000, limit: 100 }))
app.use(express.cache({ ttlMs: 5_000 }))
app.get('/time', (req, res) => res.json({ now: Date.now() }))
app.post('/upload', express.multipart({ dest: os.tmpdir() }), (req, res) => res.json(req.files.length))
app.post(
  '/orders',
  express.json(),
  express.validate({
    body: { type: 'object', properties: { qty: { type: 'integer', minimum: 1 } }, required: ['qty'] },
  }),
  (req, res) => res.status(201).json({ qty: req.body.qty }),
)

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

Measured 2026-12-14 at `df785483` (same code as `9a68425`; a second clean-tree run at `4b51a5c6` reproduces every row
within 3%), `auto` lane (`lib/lane.js`: libuv lane on 1 core without native static/compression; Tokio lane otherwise),
one process per server. CPU: 13th Gen Intel Core i7-1360P (16 threads), load 7.7, Node v24.22.1.
Load: `oha -c 100 -z 10s -w` after a `-c 50 -z 2s` warm-up, median of 3 interleaved runs, zero errors on every row.
`fulmine.js` is 5.34.4; Go is `net/http`. Raw data: [`bench/results/20261214-204021-workloads-df785483.json`](bench/results/20261214-204021-workloads-df785483.json).
Reproduce the quick check with `npm run build && npm run bench` (<=60 s) or the full suite with `npm run bench:full` (needs `oha`).

| Workload (requests per second)                              | `express@5.3.0` |  express-rs | `fulmine.js` | express-rs vs express | express-rs vs fulmine |
| :---------------------------------------------------------- | --------------: | ----------: | -----------: | --------------------: | --------------------: |
| `hello-pure` (`GET /users/:id?q=x`, closure-free, lowered)  |          58,644 | **469,547** |      185,033 |              ✅ 8.01x |          ✅ **2.54x** |
| `routes-pure` (1,000 closure-free routes, lowered)          |           6,649 | **498,118** |      125,706 |              ✅ 74.9x |          ✅ **3.96x** |
| `static-br` (static file, `accept-encoding: br`)            |          18,456 | **371,126** |       25,363 |              ✅ 20.1x |          ✅ **14.6x** |
| `static-gzip` (same file, gzip)                             |          18,795 | **374,650** |       33,170 |              ✅ 19.9x |          ✅ **11.3x** |
| `validate-shape` (POST, auth header + shape check, lowered) |          43,639 | **389,465** |      128,356 |              ✅ 8.92x |          ✅ **3.03x** |
| `dynamic-gzip` (fresh ~22 KB JSON per request, gzip)        |           6,661 |   **9,309** |        3,721 |              ✅ 1.40x |          ✅ **2.50x** |
| `dynamic-br` (same, brotli)                                 |           6,569 |   **9,204** |        3,830 |              ✅ 1.40x |          ✅ **2.40x** |
| `api` (cors + gzip + 40-item JSON)                          |          20,110 |  **77,965** |       33,103 |              ✅ 3.88x |          ✅ **2.36x** |
| `json-post@1c` (POST + schema check, 1 core, libuv lane)    |          40,744 | **197,573** |      114,745 |              ✅ 4.85x |          ✅ **1.72x** |
| `json-post@4c` (same, 4 cores pinned, Tokio lane)           |          42,100 | **192,437** |      115,566 |              ✅ 4.57x |          ✅ **1.67x** |
| `hello` (`GET /users/:id?q=x`, `res.json`)                  |          58,304 | **289,533** |      189,590 |              ✅ 4.97x |          ✅ **1.53x** |
| `realistic-stack` (helmet, cors, cookies, json, morgan)     |          26,323 |  **45,490** |       45,589 |              ✅ 1.73x |                 1.00x |
| `routes-1000` (1,000 routes, late one hit)                  |           7,216 | **120,829** |      129,329 |              ✅ 16.7x |                 0.93x |

### CPU per request (µs, lower is better)

Server CPU is utime + stime of the server's session over the timed run, per answered request. Ratio = fulmine ÷
express-rs; the [RX-58](docs/PRDs/PRD-RX-58-cpu-per-request-vs-fulmine.md) target is 2.00x (half fulmine's CPU per
request) and is still open on every row whose work runs in V8.

| Workload          | express-rs | `fulmine.js` |    Go | express-rs vs fulmine | p99 ms (express-rs / fulmine) |
| :---------------- | ---------: | -----------: | ----: | --------------------: | ----------------------------: |
| `hello-pure`      |       15.6 |          5.4 |  37.7 |                 0.35x |                   0.67 / 1.02 |
| `routes-pure`     |       14.6 |          8.0 |  32.0 |                 0.55x |                   0.65 / 0.95 |
| `static-br`       |       20.2 |         39.7 | 194.1 |             **1.96x** |                   0.71 / 5.66 |
| `static-gzip`     |       20.2 |         30.3 | 239.8 |             **1.50x** |                   0.69 / 3.35 |
| `validate-shape`  |       19.5 |          7.8 |  46.5 |                 0.40x |                   0.69 / 0.89 |
| `dynamic-gzip`    |      341.0 |        271.7 | 911.3 |                 0.80x |                 17.50 / 32.72 |
| `dynamic-br`      |      415.6 |        265.8 | 823.2 |                 0.64x |                 15.28 / 34.45 |
| `api`             |       82.6 |         30.2 | 195.6 |                 0.37x |                   2.50 / 3.23 |
| `json-post@1c`    |        5.0 |          8.7 |  12.1 |             **1.72x** |                   0.99 / 1.68 |
| `json-post@4c`    |       14.1 |          8.8 |  14.5 |                 0.62x |                   1.46 / 1.67 |
| `hello`           |       23.0 |          5.3 |  37.4 |                 0.23x |                   0.77 / 0.62 |
| `realistic-stack` |       45.7 |         22.2 |  87.8 |                 0.49x |                   4.52 / 2.51 |
| `routes-1000`     |       26.7 |          7.7 |  30.4 |                 0.29x |                   2.21 / 0.86 |

Other rows and measurements:

- **Equal cores (4):** json-post with `{ workers: 4 }` serves 268,042 rps in 156 MiB against `fulmine.js` `cluster: 4` at 237,574 rps in 372 MiB, i.e. **2.69x** its RPS per GiB (1.13x RPS); hello 2.39x RPS per GiB (1.00x RPS), validate-shape 2.60x (1.08x), realistic-stack 1.12x (0.72x). p99 is 8.1–8.2 ms on both express-rs and `fulmine.js` in those rows (Go 2.8–3.3 ms): the client is the limit for the two.
- **Idle-core waste at 4 cores:** json-post@4c on the Tokio lane costs 14.1 µs per request at the same RPS as the 1-core libuv lane (192k vs 198k rps, 5.0 µs per request). Measured per thread, the extra CPU sits on the Tokio worker threads (12.7 of 16.4 µs per request at 4 cores; still 8.2 of 11.6 at 1 core), not on the V8 thread (3.4–3.7 µs per request). The libuv lane is single-threaded: at 4 cores it drops hello to 0.58x and validate-shape to 0.26x of the Tokio lane's RPS and misses fulmine's RPS on hello (0.90x) and realistic-stack (0.71x), so the default stays one core (`CROSSOVER = 1`); the negative result is recorded in [PRD-RX-58](docs/PRDs/PRD-RX-58-cpu-per-request-vs-fulmine.md).
- **Middleware-stack profiles:** `perf` on `realistic-stack` and `api` (`bench/results/20261214-193400-perf-*.tsv`) puts 22.4% of realistic-stack CPU in `JSON.stringify` and 21.9% in the stock middleware stack plus the V8 inline caches it calls; api is 46.8% per-reply gzip (`src/native/compress.rs encode`: 32.7% deflate plus 14.1% zeroing a fresh deflate state per reply) and 19.8% `JSON.stringify`.
- **Alpine install** (`node:22-alpine`, offline warm cache): express-rs `npm i` takes 1,146 ms and serves a request.
  `fulmine.js` needs `git` to install and cannot serve on musl.

**100,000 held idle SSE streams, RSS** (own runs, not the run above: 15 s heartbeats, 60 s hold, `ulimit -n 1048576`, 4 loopback source addresses, AMD Ryzen 9 5900X 24 threads, Node v24.22.1, go1.26.3, release build, load 6–28): Go `net/http` 2,146 MiB, `express` 1,661 MiB, `fulmine.js` 432 MiB, express-rs 608–621 MiB on the default lane (Tokio on 24 threads) and 469–471 MiB with the `uv` lane forced (`LANE=uv`, a separate run). Go is measured at `87d19af`, express-rs at `87d19af` and again at `2f0a87f`. Method and per-stream numbers: [`PRD-RX-24`](docs/PRDs/done/PRD-RX-24-stream-ram-beat-go.md).

**100,000 held idle WebSocket connections, RSS** (same host and hold, `MODE=ws`): Go `net/http` + `gorilla/websocket` 1,052–1,710 MiB (Go's resident size moves between runs with GC timing; 1,710 in this one; the Go server runs 1 KiB socket buffers, half `gorilla/websocket`'s 4 KiB default, which makes Go look better here), express-rs `ws` 1,962 MiB on the default lane, and 854 MiB with the `uv` lane forced (`LANE=uv`, a separate run; Go held 1,248 MiB there). That is 1.15x Go's RAM on the default lane in the same run and **1.6x lower than Go** on `uv`, so the row is lane-dependent and is published with both numbers rather than as a win. The largest single item was a 64 KiB read buffer reserved per connection; it now starts at 8 KiB and grows to 64 KiB only when a read fills it (30,000 connections: 26.78 → 22.54 KiB per connection). Node's own `http` + `ws` holds the same 30,000-connection cell in 5.67 KiB per connection against express-rs 22.54, so on the default lane a drop-in replacement costs about 4x the memory of the server it replaces for idle WebSockets. SSE, above, is the streaming row express-rs wins. Method and per-stream numbers: [`PRD-RX-24`](docs/PRDs/done/PRD-RX-24-stream-ram-beat-go.md).

Where it stands against `fulmine.js` (2026-12-14): **2.54x and 3.96x RPS on closure-free routes that express-rs lowers to Rust**, **14.6x and 11.3x on static files**, 3.03x on `validate-shape`, 2.36x on CORS + gzip + JSON, 1.72x and 1.67x on JSON POST, 1.53x on `hello`, 2.50x/2.40x on dynamic compression, 1.00x on a realistic npm middleware stack and 0.93x on a 1,000-route table. On a route that runs your JS both servers run the same V8 code, so parity is that class's ceiling; a route express-rs can lower (no closures, one final `res.json`/`res.send`) never enters V8 and answers 2.5x to 4x faster than `fulmine.js` does. Per CPU request the order is different: static files (1.96x, 1.50x) and pinned 1-core JSON POST (1.72x) are near the 2x target, while rows that stay in V8 (`hello` 0.23x, `validate-shape` 0.40x, `realistic-stack` 0.49x) spend 2–4x fulmine's CPU per request, because the Tokio lane spreads a request over 6.7–7.6 cores while `fulmine.js` stays on one. Evidence and decisions: [PRD-RX-58](docs/PRDs/PRD-RX-58-cpu-per-request-vs-fulmine.md) and `bench/results/`.
Order of work: [`docs/PRDs/ROADMAP.md`](docs/PRDs/ROADMAP.md).
Design: [`docs/architecture.md`](docs/architecture.md). Requirements: [`docs/functional-requirements.md`](docs/functional-requirements.md).

## Limitations

- No TLS and no HTTP/2 yet (planned: [RX-12](docs/PRDs/PRD-RX-12-native-tls-http2.md)). Put a reverse proxy in front for HTTPS.
- No WebSockets yet (planned: [RX-18](docs/PRDs/PRD-RX-18-websockets.md)). SSE works.
- Not on npm yet (see Install).
- Windows (`win32-x64-msvc`) is a release target but has no CI run yet. The libuv lane (1-core HTTP/1.1 without native static/compression, RX-21/RX-22) is unix-only; Windows uses the Tokio lane.
