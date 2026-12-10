// The vendored tests require('..') and the examples require('../../'); both land here.
// LANE=uv serves every app on the libuv lane (RX-22): the test-only override, as in test/integration/_target.mjs.
const target = () => {
  if (process.env.TARGET === 'express') return require('express')
  const rs = require('../../lib/express.js')
  if (process.env.LANE !== 'uv') return rs
  return Object.assign(() => Object.assign(rs(), { [Symbol.for('express-rs.uvLane')]: true }), rs)
}
module.exports = target()
