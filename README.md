# express-rs

**Express 5 replacement for Node.js powered by a Rust core.**

Change one line and keep your app:

```js
const express = require('express-rs') // was: require('express')
```

A Rust server (`hyper` + `tokio`, bridged to V8 with `napi` v3) owns the sockets and HTTP parsing.
Your routes, middleware and error handlers run unchanged on Express 5's own router and helpers.

> Status: pre-release, not on npm yet. Measured so far on one desktop: the vendored Express 5.3.0
> test suite passes at 1259/1261 (same as real Express under the same harness), and a full Express
> app serves about 1.7x the requests per second of `express@5.3.0`. Static files are served from Rust
> without entering JS. Plans and gates: [`docs/PRDs/ROADMAP.md`](docs/PRDs/ROADMAP.md).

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
