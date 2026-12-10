'use strict'
// The vendored tests require('..') and the examples require('../../'); both land here.
module.exports = process.env.TARGET === 'express' ? require('express') : require('../../lib/express.js')
