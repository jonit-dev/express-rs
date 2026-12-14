// Run: cd dashboard && node --test test/focus.test.mjs. Vite loads the model so import.meta.glob in data.js works.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { createServer } from 'vite'

let server
let focus
before(async () => {
  server = await createServer({
    configFile: './vite.config.js',
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent',
  })
  focus = await server.ssrLoadModule('/src/focus.js')
})
after(() => server.close())

const side = (rps, p99Ms = 5, rssMb = 100) => ({ rps, p99Ms, rssMb, errors: 0 })
const run = {
  commit: 'abc',
  date: '2026-12-10',
  cpu: 'AMD Ryzen 9 5900X 12-Core Processor',
  workloads: [
    { key: 'json-post@1c', express: side(10), expressRs: side(34), fulmine: side(100), go: side(80) },
    { key: 'api', express: side(10), expressRs: side(238), fulmine: side(100) },
    { key: 'brand-new-row', express: side(10), expressRs: side(20), fulmine: side(10) },
    { key: 'hello', express: side(80), expressRs: side(90), fulmine: side(10) },
  ],
}

test('loss to fulmine goes to Fix next, win to Already winning, synthetic rows stay out of both', () => {
  const f = focus.buildFocus({ run })
  assert.equal(f.fix[0].key, 'json-post@1c')
  assert.equal(focus.gapText(f.fix[0], 'fulmine'), '0.34x of fulmine.js RPS')
  assert.ok(f.winning.some((r) => r.key === 'api'))
  assert.ok(![...f.fix, ...f.winning].some((r) => r.key === 'hello' || r.key === 'brand-new-row'))
})

test('a row below Express RPS is a gate failure and ranks first', () => {
  const f = focus.buildFocus({
    run: {
      ...run,
      workloads: [
        ...run.workloads,
        { key: 'realistic-stack', express: side(100), expressRs: side(90), fulmine: side(100) },
      ],
    },
  })
  assert.equal(f.fix[0].key, 'realistic-stack')
  assert.ok(f.fix[0].badGate)
})

test('unknown key is unrated tier 3; unrecorded known row is missing, not an error', () => {
  const f = focus.buildFocus({ run })
  const unknown = f.rows.find((r) => r.key === 'brand-new-row')
  assert.equal(unknown.rel.tier, 3)
  assert.ok(unknown.rel.unrated)
  assert.equal(f.rows.find((r) => r.key === 'hello-pure').state, 'missing')
  assert.doesNotThrow(() => focus.buildFocus({ run: { workloads: [] } }))
})

test('low-is-better metrics show the plain gap', () => {
  const f = focus.buildFocus({
    run: { ...run, sse: { rows: { 'express-rs': { heldRssMb: 149 }, fulmine: { heldRssMb: 115 } } } },
  })
  const sse = f.rows.find((r) => r.key === 'sse-10k')
  assert.equal(focus.gapText(sse, 'fulmine'), '+34 MiB RSS vs fulmine.js')
})

test('realistic-stack shows RPS first and ranks by the worse of RPS and p99 gap', () => {
  const f = focus.buildFocus({
    run: {
      ...run,
      workloads: [
        { key: 'realistic-stack', express: side(10, 20), expressRs: side(67, 9), fulmine: side(100, 8) },
        { key: 'static-br', express: side(10), expressRs: side(250), fulmine: side(10) },
      ],
    },
  })
  const r = f.fix.find((x) => x.key === 'realistic-stack')
  assert.equal(focus.gapText(r, 'fulmine'), '0.67x of fulmine.js RPS')
  assert.match(focus.gapText(r, 'fulmine', true), /^\+1\.0 ms p99 vs fulmine\.js$/)
  assert.ok(Math.abs(r.priority - 10 * (1 - 0.67)) < 1e-9) // RX-58: RPS needs parity, not 2x
  assert.deepEqual(
    f.synthWins.map((x) => x.key),
    ['static-br'],
  )
  assert.ok(!f.winning.some((x) => x.key === 'static-br'))
})

test('p99 and RSS ratios are flipped; the worse p99 gap sets the priority', () => {
  const f = focus.buildFocus({
    run: {
      ...run,
      workloads: [{ key: 'realistic-stack', express: side(10, 50), expressRs: side(95, 20), fulmine: side(100, 8) }],
      sse: { rows: { 'express-rs': { heldRssMb: 100 }, fulmine: { heldRssMb: 200 } } },
    },
  })
  const rs = f.rows.find((r) => r.key === 'realistic-stack')
  assert.equal(rs.vsAlso.fulmine, 0.4)
  assert.equal(rs.vsAlso.express, 2.5)
  assert.ok(Math.abs(rs.priority - 6) < 1e-9)
  assert.equal(f.rows.find((r) => r.key === 'sse-10k').vs.fulmine, 2)
})

test('a tier 3 row below Express fails the gate and shows in Fix next; a gate failure never counts as winning', () => {
  const f = focus.buildFocus({
    run: {
      ...run,
      workloads: [
        { key: 'hello', express: side(100), expressRs: side(50), fulmine: side(10) },
        { key: 'api', express: side(100), expressRs: side(90), fulmine: side(50) },
      ],
    },
  })
  assert.ok(f.fix.some((r) => r.key === 'hello'))
  assert.equal(f.counts.gates, 2)
  assert.ok(!f.winning.some((r) => r.key === 'api'))
  assert.ok(!f.synthWins.some((r) => r.key === 'hello'))
})

test('memory identifies the workload or the number of rows in the median', () => {
  const memory = (workloads) => focus.buildFocus({ run: { ...run, workloads } }).rows.find((r) => r.key === 'memory')
  const stack = { key: 'realistic-stack', expressRs: side(30, 5, 178) }
  assert.match(memory([stack]).label, /realistic-stack/)
  const mixed = memory([stack, run.workloads[0]])
  assert.match(mixed.label, /2 workloads/)
  assert.equal(mixed.vals.expressRs, 139)
})

test('mixed workers keep throughput per GiB distinct from single-process RSS and count worker errors', () => {
  const f = focus.buildFocus({
    run: {
      workloads: [{ key: 'realistic-stack', expressRs: side(30, 5, 125), fulmine: side(40) }],
      equalCoreStack: {
        cores: 2,
        expressRs: { ...side(60, 6, 240), errors: 3 },
        fulmineCluster: side(80, 4, 640),
        expressRsRpsPerGib: 256,
        fulmineRpsPerGib: 128,
      },
    },
  })
  const row = (key) => f.rows.find((r) => r.key === key)
  assert.equal(row('equal-core-realistic-stack').vs.fulmine, 2)
  assert.equal(row('equal-core-realistic-stack').vsAlso.fulmine, 0.75)
  assert.ok(!f.winning.includes(row('equal-core-realistic-stack')))
  assert.match(row('equal-core-realistic-stack').label, /2 cores/)
  assert.equal(row('realistic-stack').vs.fulmine, 0.75)
  assert.equal(row('memory').vals.expressRs, 125)
  assert.equal(row('errors').gate.text, '3 errors')
})

test('RPS parity is required even when worker memory efficiency leads', () => {
  function result(rps, efficiency = 2) {
    const expressRs = side(rps)
    const fulmine = side(100)
    return focus.buildFocus({
      run: {
        workloads: [{ key: 'realistic-stack', expressRs, fulmine }],
        equalCoreStack: {
          cores: 4,
          expressRs,
          fulmineCluster: fulmine,
          expressRsRpsPerGib: efficiency * 100,
          fulmineRpsPerGib: 100,
        },
      },
    })
  }
  for (const key of ['realistic-stack', 'equal-core-realistic-stack']) {
    assert.ok(result(99).fix.some((r) => r.key === key))
    assert.ok(result(100).winning.some((r) => r.key === key))
  }
  assert.ok(result(100, 0.99).fix.some((r) => r.key === 'equal-core-realistic-stack'))
})

test('opt-in workers cannot satisfy the drop-in gate', () => {
  const eq = (rps) => ({
    cores: 4,
    expressRs: side(rps),
    fulmineCluster: side(100),
    expressRsRpsPerGib: rps,
    fulmineRpsPerGib: 100,
  })
  const { rows } = focus.buildFocus({
    run: {
      workloads: [{ key: 'realistic-stack', expressRs: side(80), fulmine: side(100) }],
      equalCoreStack: eq(90),
      equalCoreAdapters: eq(220),
      equalCoreSnapshot: eq(230),
    },
  })
  const raw = (key) => rows.find((row) => row.key === key).vsAlso.fulmine
  assert.equal(raw('equal-core-realistic-stack'), 0.9)
  assert.equal(raw('equal-core-stack-opt-in'), 2.2)
  assert.equal(raw('equal-core-stack-snapshot'), 2.3)
})

// RX-58: CPU per request is the primary target (express-rs at half of fulmine's CPU), RPS only needs parity.
const cpuSide = (rps, cpuUsPerReq) => ({ ...side(rps), cpuUsPerReq })
const cpuRow = (rs, fu) =>
  focus.buildFocus({ run: { workloads: [{ key: 'json-post@1c', expressRs: rs, fulmine: fu }] } })

test('CPU per request below 2x fulmine efficiency goes to Fix next even when RPS leads', () => {
  const f = cpuRow(cpuSide(400, 24.8), cpuSide(100, 5.6))
  assert.equal(f.fix[0].key, 'json-post@1c')
  assert.equal(focus.cpuGapText(f.fix[0], 'fulmine'), '0.23x of fulmine.js CPU efficiency (24.8 vs 5.6 µs/req)')
})

test('2x fulmine CPU efficiency with RPS parity wins without 2x RPS', () => {
  const f = cpuRow(cpuSide(100, 2.5), cpuSide(100, 5))
  assert.ok(f.winning.some((r) => r.key === 'json-post@1c'))
  assert.ok(cpuRow(cpuSide(100, 2.6), cpuSide(100, 5)).fix.some((r) => r.key === 'json-post@1c'))
})

test('each row shows the cores each side burned, equal-core rows too', () => {
  const r = cpuRow(cpuSide(266911, 24.8), cpuSide(179549, 5.6)).fix[0]
  assert.equal(focus.coresText(r), 'cores burned: express-rs 6.6 · fulmine.js 1.0')
  const eq = focus
    .buildFocus({
      run: {
        equalCore: {
          cores: 4,
          expressRs: cpuSide(264850, 7.45),
          fulmineCluster: cpuSide(234939, 12.5),
          expressRsRpsPerGib: 2,
          fulmineRpsPerGib: 1,
        },
      },
    })
    .rows.find((x) => x.key === 'equal-core')
  assert.equal(eq.vsCpu.fulmine.toFixed(2), '1.68')
  assert.equal(focus.coresText(eq), 'cores burned: express-rs 2.0 · fulmine.js 2.9')
})
