import { execFile } from 'node:child_process'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { isExpress } from './_target.mjs'

const run = promisify(execFile)
const tsc = (config) => run(process.execPath, ['node_modules/typescript/bin/tsc', '-p', config])

// Target-independent: it compiles the fixture, so run it once (with the express-rs target).
test('AC-1: strict TypeScript fixture compiles against express-rs and against express', {
  skip: isExpress,
}, async () => {
  await tsc('test/types/tsconfig.json')
  await tsc('test/types/tsconfig.express.json')
  await tsc('test/types/tsconfig.native.json') // RX-19 opt-in middleware: express-rs only
})
