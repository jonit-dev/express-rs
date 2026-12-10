// The vendored tests require('..') and the examples require('../../'); both land here.
// The lane is forced (internal override of lib/lane.js): LANE=uv the libuv lane, otherwise the Tokio lane.
const target = () => {
  if (process.env.TARGET === 'express') return require('express')
  const rs = require('../../lib/express.js')
  const lane = process.env.LANE === 'uv' ? 'uv' : 'tokio'
  return Object.assign(() => Object.assign(rs(), { [Symbol.for('express-rs.lane')]: lane }), rs)
}
module.exports = target()
