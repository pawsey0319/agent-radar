import test from 'node:test'
import assert from 'node:assert/strict'
import { createStandaloneProjection } from '../../radar-core/src/standalone-projection.js'

test('WorkBuddy requests are separate, quiet on replay and never masquerade as roots', () => {
  let ts = Date.now()
  const core = createStandaloneProjection({ now: () => ts, ttlBySource: { workbuddy: { staleMs: 500 } } })
  core.setSourceConnected('workbuddy', true)
  const send = (sessionId, requestId, clear = false, replay = false) => core.ingest({ src: 'workbuddy', sessionId, requestId,
    kind: clear ? 'wait-cleared' : 'session', state: clear ? 'unknown' : 'needs-approval', ts: ++ts, title: 'not for display' }, { replay })
  send('archive', 'a', false, true)
  assert.deepEqual(core.snapshot().items, [])
  assert.deepEqual(core.drainNotifications(), [])
  send('first', 'a'); send('first', 'b'); send('second', 'a'); send('first', 'a')
  const { items, counts } = core.snapshot()
  assert.equal(counts.approvals, 3); assert.equal(counts.pending, 3); assert.equal(counts.running, 0)
  assert.equal(new Set(items.map(x => x.id)).size, 3)
  assert.ok(items.every(x => x.kind === 'approval' && x.status === 'needs-approval' && !x.actions.length))
  assert.doesNotMatch(JSON.stringify(items), /not for display|first|second/)
  send('first', 'a', true)
  const n = core.drainNotifications()
  assert.equal(n.length, 2)
  assert.ok(n.every(x => !x.completion && core.snapshot().items.some(y => y.id === x.target.id)))
  send('first', 'a'); assert.equal(core.snapshot().counts.approvals, 2)
  ts += 501; assert.equal(core.snapshot().items.length, 0)
  send('third', 'a'); core.setSourceConnected('workbuddy', false)
  assert.deepEqual(core.drainNotifications(), []); assert.deepEqual(core.snapshot().items, [])
})
