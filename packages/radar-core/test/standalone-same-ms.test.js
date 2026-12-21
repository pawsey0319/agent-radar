import assert from 'node:assert/strict'
import test from 'node:test'
import { createStandaloneProjection } from '../src/standalone-projection.js'

const ts = 1_800_000_000_000
const src = 'claude-code'
const start = (epochId, seq, instanceId = 'I') => ({ src, sessionId: 's', root: true, client: 'cli',
  instanceId, epochId, seq, ts, kind: 'session-start', state: 'running', eventId: `subscription:${seq}` })
const stop = (epochId, seq, instanceId) => ({ ...start(epochId, seq, instanceId), kind: 'done', state: 'done' })
const proof = (epochId, state, instanceId = 'I') => ({ src, sessionId: 's', instanceId, epochId, state, observedAt: ts })
function frozen() {
  const projection = createStandaloneProjection({ now: () => ts })
  projection.setSourceConnected(src, true)
  return projection
}

test('frozen A → B: late A cannot close or renew B; only B Stop notifies, with original clock', () => {
  const p = frozen()
  assert.ok(p.ingest(start('A', 1)))
  const a = p.snapshot().items[0]
  assert.ok(p.ingest(start('B', 3)), 'higher live receipt sequence must advance this exact instance')
  const b = p.snapshot().items[0]
  assert.notEqual(b.turnKey, a.turnKey)
  assert.equal(b.startedAt, ts)
  assert.equal(b.updatedAt, ts)
  for (const event of [start('A', 1), start('A', 2), start('B', 3), start('B', 4), stop('A', 5)]) {
    assert.equal(p.ingest(event), false)
  }
  for (const state of ['alive', 'exited']) assert.equal(p.observeProcess(proof('A', state)), false)
  assert.deepEqual(p.snapshot().items, [b])
  assert.deepEqual(p.drainNotifications(), [])
  assert.ok(p.ingest(stop('B', 6)))
  assert.equal(p.ingest(stop('B', 6)), false)
  assert.equal(p.ingest(stop('B', 7)), false)
  assert.equal(p.observeSelection({ ...proof('B'), selected: true, loaded: true, foreground: true, finishedAt: ts }), false)
  assert.equal(p.snapshot().counts.running, 0)
  assert.equal(p.snapshot().counts.doneUnread, 1)
  const notes = p.drainNotifications()
  assert.equal(notes.length, 1)
  assert.equal(notes[0].target.turnKey, b.turnKey)
  assert.equal(notes[0].completion.finishedAt, ts)
  assert.deepEqual(p.drainNotifications(), [])
})

test('frozen verified exits only withdraw their own instance and never imply success', () => {
  const p = frozen()
  assert.ok(p.ingest(start('A', 1)))
  assert.ok(p.ingest(start('A', 2, 'J')))
  p.ingest(start('B', 3))
  p.ingest(start('B', 4, 'J'))
  assert.equal(p.snapshot().counts.running, 2)
  assert.ok(p.observeProcess(proof('B', 'exited')))
  assert.equal(p.snapshot().counts.running, 1)
  assert.equal(p.snapshot().items.find(item => item.instanceId === 'J').status, 'running')
  assert.ok(p.observeProcess(proof('B', 'exited', 'J')))
  assert.deepEqual(p.snapshot().items.map(item => item.status), ['unknown', 'unknown'])
  assert.equal(p.snapshot().counts.running, 0)
  assert.deepEqual(p.drainNotifications(), [])
})

test('frozen starts after completion and beyond the event cache use receipt order, not time inflation', () => {
  const p = frozen()
  assert.ok(p.ingest(start('A', 1)))
  assert.ok(p.ingest(stop('A', 2)))
  const [a] = p.drainNotifications()
  for (let seq = 3; seq <= 4100; seq++) assert.ok(p.ingest(start(`turn-${seq}`, seq)), `start ${seq}`)
  assert.equal(p.ingest(start('A', 1)), false)
  assert.equal(p.ingest(stop('A', 2)), false)
  assert.ok(p.ingest(stop('turn-4100', 4101)))
  const notes = p.drainNotifications()
  assert.equal(notes.length, 1)
  assert.notEqual(notes[0].target.turnKey, a.target.turnKey)
  assert.equal(notes[0].completion.finishedAt, ts)
})

test('no tie-break across sources, generations, replay, unverified peers, missing or unordered sequences', () => {
  for (const [first, second, replay = false] of [
    [{}, { seq: 1 }], [{}, { seq: 0 }], [{}, { seq: undefined }], [{ seq: undefined }, {}],
    [{}, { epochId: undefined }], [{ instanceId: undefined }, { instanceId: undefined }],
    [{}, {}, true], [{}, { ts: ts - 1 }], [{}, { seq: 0, ts: ts + 1 }],
    ...['codex', 'dsh', 'claude-desktop', 'dumate'].map(src => [{ src }, { src }]),
  ]) {
    const p = frozen()
    if (first.src) p.setSourceConnected(first.src, true)
    assert.ok(p.ingest({ ...start('A', 1), ...first }))
    const before = p.snapshot()
    assert.equal(p.ingest({ ...start('B', 2), ...second }, { replay }), false, JSON.stringify({ first, second, replay }))
    assert.deepEqual(p.snapshot(), before)
  }
  const p = frozen()
  assert.ok(p.ingest(start('A', 1)))
  p.setSourceConnected(src, false)
  p.setSourceConnected(src, true)
  assert.equal(p.ingest(start('B', 2)), false)
  assert.equal(p.snapshot().items[0].status, 'stale')
})
