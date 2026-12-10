// RX-17: in-memory dispatch via light-my-request without opening a listening port.
// Loaded lazily so apps that never call app.inject() pay no startup cost.
const express = require('express')
const { bind } = require('./context')

let cached

function load() {
  if (!cached) {
    const lmr = require('light-my-request')
    const LmrRequest = require('light-my-request/lib/request')
    const LmrResponse = require('light-my-request/lib/response')
    cached = {
      lmr,
      protos: {
        request: Object.create(LmrRequest.prototype, Object.getOwnPropertyDescriptors(express.request)),
        response: Object.create(LmrResponse.prototype, Object.getOwnPropertyDescriptors(express.response)),
      },
    }
  }
  return cached
}

function injectProtos() {
  return load().protos
}

// Wrap app in an arrow function so light-my-request's Express detection cannot mutate
// app.request / app.response prototypes globally.
function inject(options, callback) {
  return load().lmr(
    bind((req, res) => this(req, res)),
    options,
    callback,
  )
}

module.exports = { inject, injectProtos }
