# express-rs

**Express 5 replacement for Node.js powered by a Rust core.**

Change one line and keep your app:

```js
const express = require('express-rs') // was: require('express')
```

A Rust server (`hyper` + `tokio`, bridged to V8 with `napi` v3) owns the sockets and HTTP parsing.
Your routes, middleware and error handlers run unchanged on Express 5's own router and helpers.

> Status: pre-release, not on npm yet. The vendored Express 5.3.0 test suite passes at 1259/1261
> (same as real Express under the same harness).

## Goal

**Beat [`fulmine.js`](https://www.npmjs.com/package/fulmine.js)**, the fastest Express 5 drop-in today
(µWebSockets.js core), while keeping its promise: change one import, keep your app.

- **Match it** on routes your JS handles. Both servers run the same V8 code, so parity is the ceiling there.
- **Beat it** where µWebSockets.js runs everything on one thread: compression, large bodies, static files and TLS
  run on Rust worker threads here.
- **Beat it on install and safety:** prebuilt npm binaries for every platform, Alpine (`musl`) included, with no
  `git` and no compiler. A Rust panic becomes a JS `Error`, not a crashed process.

## Where we are

Head-to-head on one desktop (Ryzen 9 5900X, Node 24.22.1, one process per server, `oha -c 100 -z 8s`,
2026-12-09, commit `ae6b686`, machine load 17–32, so read the numbers as rough):

| Workload                          | `express@5.3.0` | `fulmine.js` 5.34.4 | express-rs     | express-rs vs fulmine |
| --------------------------------- | --------------- | ------------------- | -------------- | --------------------- |
| `GET /users/:id?q=x` → `res.json` | 17,964 rps      | 78,630 (4.38x)      | 30,357 (1.69x) | ❌ 0.39x              |
| JSON POST echo                    | 12,666 rps      | 46,691 (3.69x)      | 19,577 (1.55x) | ❌ 0.42x              |
| CORS + gzip + JSON                | 6,565 rps       | 16,167 (2.46x)      | 15,747 (2.40x) | ⚠️ 0.97x              |
| Static 3 KB file                  | 11,854 rps      | 53,884 (4.55x)      | 76,199 (6.43x) | ✅ 1.41x              |

Against Express alone at the latest commit (`9ae5cec`, `bench/workloads.sh`, median of 3, `-c 100 -z 10s`):
static 6.00x, JSON POST 1.74x, CORS + gzip + JSON 2.22x.

**Install** (checked on `fulmine.js` 5.34.4): fulmine pulls `uWebSockets.js` from GitHub, so `npm i` needs `git`,
and it ships only glibc binaries, one per Node version. express-rs ships one prebuilt binary per platform,
including `linux-x64-musl` and `linux-arm64-musl`.

## How we get there

Today every JS-handled request crosses a thread: a Tokio worker hands it to Node's thread and waits for the answer.
fulmine pays no such hop, and that is most of the gap above. The target design
([`docs/architecture.md`](docs/architecture.md)) has four layers:

1. **Route compiler** at `listen()`: one Rust radix table, with the middleware chain in front of each route worked out once.
2. **Two lanes:** plain HTTP/1.1 runs hyper on Node's own event loop, so JS runs with no thread hop. TLS and HTTP/2
   stay on Tokio worker threads.
3. **Offload pool:** compression, file reads and body buffering run on Rust threads and come back in batches.
4. **Lean request objects:** no streams, headers object or parsed query unless your code reads them.

Order of work, targets and gates: [`docs/PRDs/ROADMAP.md`](docs/PRDs/ROADMAP.md).
Requirements: [`docs/functional-requirements.md`](docs/functional-requirements.md).

## TypeScript, tracing and tests

- **Types:** `import express from 'express-rs'` types exactly like `express`. The package re-exports `@types/express`,
  so `cookie-parser`, `helmet`, `passport` and `express-session` types work unchanged.
- **AsyncLocalStorage:** a store active in a middleware, or when `listen()` ran, is visible in later middleware,
  `req` `data`/`end`, `res` `finish`/`close` and `drain`, as in Node `http`.
- **Tracing:** the `http.server.response.created`, `http.server.request.start` and `http.server.response.finish`
  `diagnostics_channel` messages are published, with Node's payload keys, only while something subscribes.
  OpenTelemetry's `@opentelemetry/instrumentation-http` works through its `http.Server.prototype.emit` patch.
- **supertest:** `supertest(app)` runs the app on Node `http` with Express's own `req`/`res` prototypes. It tests your
  routes and middleware, not the Rust path. `supertest(app.listen(0))` tests the Rust path.
