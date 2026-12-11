// RX-01 proof-of-concept layer: a lazy req wrapper and a res with json().
const { RustServer } = require('../index.js')
const { drive } = require('./batch')
const querystring = require('node:querystring')

const JSON_TYPE = 'content-type:application/json; charset=utf-8\n'

class Req {
  constructor(handle) {
    this.handle = handle
    this._params = undefined
    this._query = undefined
  }
  get params() {
    this._params ??= this.handle.params()
    return this._params
  }
  get query() {
    this._query ??= querystring.parse(this.handle.rawQuery)
    return this._query
  }
}

class Res {
  constructor(handle) {
    this.handle = handle
    this.statusCode = 200
  }
  status(code) {
    this.statusCode = code
    return this
  }
  json(obj) {
    this.handle.reply(this.statusCode, JSON_TYPE, JSON.stringify(obj))
  }
}

function fail(handle) {
  try {
    handle.reply(500, '', 'Internal Server Error')
  } catch {}
}

function createServer({ timeoutMs } = {}) {
  const server = new RustServer(timeoutMs)
  return {
    route(method, path, fn) {
      const run = (batch) => {
        for (const handle of batch) {
          try {
            const out = fn(new Req(handle), new Res(handle))
            if (out && typeof out.then === 'function') out.then(undefined, () => fail(handle))
          } catch {
            fail(handle)
          }
        }
      }
      const queue = server.addRoute(method, path, (batch) => drive(queue, run, batch))
    },
    listen: (port, host) => server.listen(port, host).port,
    close: () => server.close(),
  }
}

module.exports = { createServer }
