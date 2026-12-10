import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ExpressInstrumentation } from '@opentelemetry/instrumentation-express'
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http'
import { NodeSDK } from '@opentelemetry/sdk-node'
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace'

process.env.OTEL_METRICS_EXPORTER = 'none' // spans only: no OTLP exporters to wait on at shutdown
process.env.OTEL_LOGS_EXPORTER = 'none'
// OpenTelemetry must be started before express and http are loaded, so the target loads after it.
const exporter = new InMemorySpanExporter()
const sdk = new NodeSDK({
  spanProcessors: [new SimpleSpanProcessor({ exporter })],
  instrumentations: [new HttpInstrumentation(), new ExpressInstrumentation()],
})
sdk.start()
const { express, start } = await import('./_target.mjs')

test('AC-4: auto-instrumentation yields one server span per request with route, status and method', async () => {
  const app = express()
  app.get('/users/:id', (req, res) => res.status(201).json({ id: req.params.id }))
  app.get('/boom', () => {
    throw new Error('boom')
  })
  const s = await start(app)
  try {
    assert.equal((await fetch(`${s.base}/users/7?x=1`)).status, 201)
    assert.equal((await fetch(`${s.base}/users/8`)).status, 201)
    assert.equal((await fetch(`${s.base}/boom`)).status, 500)
    await new Promise((r) => setTimeout(r, 100))
  } finally {
    await s.close()
  }
  const servers = exporter.getFinishedSpans().filter((sp) => sp.kind === 1) // SpanKind.SERVER
  assert.equal(servers.length, 3)
  const [a, b, c] = servers
  for (const sp of [a, b]) {
    assert.equal(sp.attributes['http.request.method'], 'GET')
    assert.equal(sp.attributes['http.response.status_code'], 201)
    assert.equal(sp.attributes['http.route'], '/users/:id')
  }
  assert.equal(a.attributes['url.path'], '/users/7')
  assert.equal(c.attributes['http.response.status_code'], 500)
  assert.equal(c.attributes['http.route'], '/boom')
  await sdk.shutdown()
})
