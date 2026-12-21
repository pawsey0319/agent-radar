import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createStandaloneProjection } from '../src/standalone-projection.js'

test('only exact post-finish foreground selection clears this source instance turn', () => {
  let now = 1_800_000_000_000
  const projection = createStandaloneProjection({ now: () => now })
  projection.setSourceConnected('claude-code', true)
  const emit = (kind, state, ts, epochId, instanceId = 'process-a') => projection.ingest({
    src: 'claude-code', sessionId: 'session-x', root: true, kind, state, ts, epochId, instanceId,
  }, { replay: false })
  assert.equal(emit('session-start', 'running', now, 'turn-1'), true)
  now++
  assert.equal(emit('done', 'done', now, 'turn-1'), true)
  const finishedAt = now
  const row = projection.snapshot().items[0]
  assert.equal(projection.snapshot().counts.doneUnread, 1)
  const [notice] = projection.drainNotifications()
  assert.equal(notice.target.instanceId, row.instanceId, 'completion target must retain the exact validated process instance')
  assert.equal(notice.completion.instanceId, row.instanceId)
  assert.equal(notice.target.id, row.id)
  assert.equal(notice.target.turnKey, row.turnKey)
  assert.equal(notice.completion.id, row.id)
  assert.equal(notice.completion.turnKey, row.turnKey)
  assert.equal(notice.completion.finishedAt, row.finishedAt)
  const proof = { src: 'claude-code', sessionId: 'session-x', instanceId: 'process-a', epochId: 'turn-1', finishedAt,
    observedAt: ++now, foreground: true, selected: true, loaded: true }
  assert.equal(projection.observeSelection({ ...proof, foreground: false }), false)
  assert.equal(projection.observeSelection({ ...proof, observedAt: finishedAt - 1 }), false)
  assert.equal(projection.observeSelection({ ...proof, observedAt: finishedAt }), false)
  assert.equal(projection.observeSelection({ ...proof, observedAt: now + 1 }), false)
  assert.equal(projection.observeSelection({ ...proof, epochId: undefined }), false)
  assert.equal(projection.observeSelection({ ...proof, instanceId: undefined }), false)
  assert.equal(projection.observeSelection({ ...proof, epochId: undefined, instanceId: undefined }), false)
  assert.equal(projection.observeSelection({ ...proof, epochId: 'turn-2' }), false)
  assert.equal(projection.observeSelection({ ...proof, instanceId: 'process-b' }), false)
  assert.equal(projection.snapshot().counts.doneUnread, 1)
  assert.equal(projection.observeSelection(proof), true)
  assert.equal(projection.observeSelection(proof), false)
  assert.equal(projection.snapshot().counts.doneUnread, 0)
  assert.equal(projection.snapshot().items.length, 0)
  projection.setSourceConnected('claude-code', false)
  projection.setSourceConnected('claude-code', true)
  assert.equal(projection.snapshot().counts.doneUnread, 0)
})

test('a clear for one turn does not clear a later turn or another source', () => {
  let now = 1_800_000_100_000
  const projection = createStandaloneProjection({ now: () => now })
  for (const src of ['claude-code', 'codex']) projection.setSourceConnected(src, true)
  const done = (src, epochId, instanceId) => {
    assert.equal(projection.ingest({ src, sessionId: 'same-id', root: true, kind: 'session-start', state: 'running', ts: now++, epochId, instanceId }, { replay: false }), true)
    assert.equal(projection.ingest({ src, sessionId: 'same-id', root: true, kind: 'done', state: 'done', ts: now++, epochId, instanceId }, { replay: false }), true)
  }
  done('claude-code', 'turn-1', 'instance-1')
  const finish1 = now - 1
  assert.equal(projection.observeSelection({ src: 'claude-code', sessionId: 'same-id', epochId: 'turn-1', instanceId: 'instance-1', finishedAt: finish1,
    observedAt: now, foreground: true, selected: true, loaded: true }), true)
  done('claude-code', 'turn-2', 'instance-1')
  done('codex', 'turn-1', 'instance-2')
  assert.equal(projection.snapshot().counts.doneUnread, 2)
})

test('completion target does not invent missing instance identity', () => {
  let now = 1_800_000_150_000
  const projection = createStandaloneProjection({ now: () => now })
  projection.setSourceConnected('claude-code', true)
  assert.equal(projection.ingest({ src: 'claude-code', sessionId: 'session-no-instance', root: true,
    kind: 'session-start', state: 'running', ts: now++, epochId: 'turn-no-instance' }, { replay: false }), true)
  assert.equal(projection.ingest({ src: 'claude-code', sessionId: 'session-no-instance', root: true,
    kind: 'done', state: 'done', ts: now++, epochId: 'turn-no-instance' }, { replay: false }), true)
  const row = projection.snapshot().items[0]
  const [notice] = projection.drainNotifications()
  assert.equal(notice.target.id, row.id)
  assert.equal(notice.target.turnKey, row.turnKey)
  assert.equal(notice.completion.id, row.id)
  assert.equal(notice.completion.turnKey, row.turnKey)
  assert.equal(Object.hasOwn(notice.target, 'instanceId'), false)
  assert.equal(Object.hasOwn(notice.completion, 'instanceId'), false)
})

test('only the associated process instance exit withdraws activity as unknown', () => {
  let now = 1_800_000_200_000
  const projection = createStandaloneProjection({ now: () => now })
  projection.setSourceConnected('claude-code', true)
  assert.equal(projection.ingest({ src: 'claude-code', sessionId: 'session', root: true, kind: 'session-start', state: 'running',
    ts: now, epochId: 'turn', instanceId: 'process-1' }, { replay: false }), true)
  assert.equal(projection.snapshot().counts.running, 1)
  assert.equal(projection.observeProcess({ src: 'claude-code', sessionId: 'session', instanceId: 'same-name-different-process', epochId: 'turn', observedAt: ++now, state: 'exited' }), false)
  assert.equal(projection.observeProcess({ src: 'claude-code', sessionId: 'session', instanceId: 'process-1', epochId: 'wrong-turn', observedAt: now, state: 'exited' }), false)
  assert.equal(projection.observeProcess({ src: 'claude-code', sessionId: 'session', instanceId: 'process-1', epochId: 'turn', observedAt: now, state: 'exited' }), true)
  assert.equal(projection.snapshot().counts.running, 0)
  assert.equal(projection.snapshot().items[0].status, 'unknown')
})

test('a full exact CLI session mirror is suppressed but unrelated Desktop roots remain', () => {
  let now = 1_800_000_300_000
  const projection = createStandaloneProjection({ now: () => now })
  for (const src of ['claude-code', 'claude-desktop']) projection.setSourceConnected(src, true)
  for (const event of [
    { src: 'claude-code', sessionId: 'full-cli-id', root: true, kind: 'session-start', state: 'running', ts: now++, epochId: 'cli-turn' },
    { src: 'claude-desktop', sessionId: 'desktop-mirror', cliSessionId: 'full-cli-id', root: true, kind: 'session-start', state: 'running', ts: now++, epochId: 'desktop-turn' },
    { src: 'claude-desktop', sessionId: 'desktop-independent', cliSessionId: 'another-full-id', root: true, kind: 'session-start', state: 'running', ts: now++, epochId: 'independent-turn' },
  ]) assert.equal(projection.ingest(event, { replay: false }), true)
  const rows = projection.snapshot().items
  assert.equal(rows.length, 2)
  assert.equal(rows.some(row => row.id === 'claude-desktop:desktop-mirror'), false)
  assert.equal(rows.some(row => row.id === 'claude-desktop:desktop-independent'), true)
  assert.equal(rows.some(row => Object.hasOwn(row, 'cliSessionId')), false)
})
