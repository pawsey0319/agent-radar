import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { createStandaloneProjection } from '../../radar-core/src/standalone-projection.js'

const NOW = 1_800_000_000_000
const SRC = 'claude-code'
const start = (id, epochId, ts) => ({ src: SRC, sessionId: id, root: true, kind: 'session-start', state: 'running', ts, epochId, instanceId: 'process-1' })
const end = (id, epochId, state, ts) => ({ ...start(id, epochId, ts), kind: state, state })
const turnKey = epochId => createHash('sha256').update(JSON.stringify(['epoch', epochId])).digest('hex')

function connected(path) {
  const p = createStandaloneProjection({ now: () => NOW, notificationLedgerPath: path })
  p.setSourceConnected(SRC, true)
  return p
}

test('only a newly delivered completion carries the exact current root key; replay stays silent', (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'radar-completion-'))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const ledger = join(temp, 'notices.json')
  const p = connected(ledger)
  for (const [id, state] of [['complete', 'done'], ['fail', 'failed'], ['cancel', 'canceled']]) {
    const epochId = `epoch-${id}`
    assert.equal(p.ingest(start(id, epochId, NOW - 1000)), true)
    assert.equal(p.ingest(end(id, epochId, state, NOW)), true)
  }
  const notices = p.drainNotifications()
  const row = p.snapshot().items.find(r => r.status === 'done')
  assert.equal(notices.length, 3)
  assert.deepEqual(notices.filter(x => x.completion).map(x => x.completion), [{ src: row.src, id: row.id,
    finishedAt: row.finishedAt, turnKey: turnKey('epoch-complete'), instanceId: 'process-1' }])
  assert.equal(row.turnKey, turnKey('epoch-complete'))
  assert.deepEqual(p.drainNotifications(), [])
  assert.equal(p.ingest(end('complete', 'epoch-complete', 'done', NOW)), false)
  const restarted = connected(ledger)
  restarted.ingest(start('complete', 'epoch-complete', NOW - 1000), { replay: true })
  restarted.ingest(end('complete', 'epoch-complete', 'done', NOW), { replay: true })
  assert.deepEqual(restarted.drainNotifications(), [])
  const repeatedDelivery = connected(ledger)
  repeatedDelivery.ingest(start('complete', 'epoch-complete', NOW - 1000))
  repeatedDelivery.ingest(end('complete', 'epoch-complete', 'done', NOW))
  assert.equal(repeatedDelivery.snapshot().counts.doneUnread, 1)
  assert.deepEqual(repeatedDelivery.drainNotifications(), [])
})

test('late selection receipt cannot clear a later turn of the same session', () => {
  const temp = mkdtempSync(join(tmpdir(), 'radar-turn-clear-'))
  const ledger = join(temp, 'notices.json')
  try {
    let now = NOW
    const p = createStandaloneProjection({ now: () => now, notificationLedgerPath: ledger })
    p.setSourceConnected(SRC, true)
    assert.equal(p.ingest(start('same', 'turn-1', now++)), true)
    assert.equal(p.ingest(end('same', 'turn-1', 'done', now++)), true)
    const firstFinished = now - 1
    assert.equal(p.drainNotifications().length, 1)
    assert.equal(p.ingest(start('same', 'turn-2', now++)), true)
    assert.equal(p.ingest(end('same', 'turn-2', 'done', now++)), true)
    const secondFinished = now - 1
    assert.equal(p.snapshot().counts.doneUnread, 1)
    assert.equal(p.observeSelection({ src: SRC, sessionId: 'same', instanceId: 'process-1', epochId: 'turn-1',
      finishedAt: firstFinished, observedAt: now++, foreground: true, selected: true, loaded: true }), false)
    assert.equal(p.snapshot().counts.doneUnread, 1)
    assert.equal(p.drainNotifications().length, 1)
    assert.equal(p.observeSelection({ src: SRC, sessionId: 'same', instanceId: 'process-1', epochId: 'turn-2',
      finishedAt: secondFinished, observedAt: now++, foreground: true, selected: true, loaded: true }), true)
    assert.equal(p.snapshot().counts.doneUnread, 0)
    const restarted = createStandaloneProjection({ now: () => now, notificationLedgerPath: ledger })
    restarted.setSourceConnected(SRC, true)
    assert.equal(restarted.ingest(start('same', 'turn-2', secondFinished - 1), { replay: true }), true)
    assert.equal(restarted.ingest(end('same', 'turn-2', 'done', secondFinished), { replay: true }), true)
    assert.equal(restarted.snapshot().counts.doneUnread, 0)
    assert.deepEqual(restarted.drainNotifications(), [])
  } finally { rmSync(temp, { recursive: true, force: true }) }
})
