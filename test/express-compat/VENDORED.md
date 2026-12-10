# Vendored Express test suite

- Source: https://github.com/expressjs/express, tag `v5.3.0`, commit `cf6722bf89a86905281d9160b6482e08166b5ef0`.
- Copied unchanged: `test/` and `examples/` (the acceptance tests load the examples). License: MIT, see `LICENSE`.
- Do not edit anything under `test/` or `examples/`. `node scripts/compat-report.mjs --check-vendored` compares every file with the tag.

Added by express-rs (not vendored):

- `index.js`: the tests' `require('..')` and the examples' `require('../../')` resolve here. It loads express-rs, or real `express@5.3.0` with `TARGET=express`.
- `lib/utils.js`, `lib/express.js`: the tests import `../lib/utils` and the examples `../../lib/express`. They re-export express internals and the target.
- `support/supertest-shim.js`: makes `request(app)` call `app.listen(0)` and pass the URL to the real supertest, for both targets.
- `SKIPPED.md`: out-of-scope files, one reason each.
