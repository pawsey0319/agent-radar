import { runWorker } from '../../src/worker.js'
import { projectionFixture, rootFixture, sourceFixture } from './providers.mjs'
const fixture = sourceFixture('claude-code')
const original = fixture.subscribe
fixture.subscribe = function (cursor, emit, ctx) {
  const sub = original.call(this, cursor, emit, ctx)
  emit(rootFixture, { replay: true, cursor: 1 })
  return sub
}
runWorker({ adapters: [fixture], projection: projectionFixture() })
