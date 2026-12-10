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
