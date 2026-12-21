import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStandaloneProjection } from '../src/standalone-projection.js'

const src = 'claude-code'
const base = { src, sessionId: 'x', instanceId: 'I', epochId: 'A', root: true, title: 'same title' }
const start = { ...base, kind: 'turn-start', state: 'running' }
const done = { ...base, kind: 'done', state: 'done' }
const selected = { ...base, foreground: true, loaded: true, selected: true }
const fixture = (notificationLedgerPath) => {
  let clock = 1_800_000_000_000
  const p = createStandaloneProjection({ now: () => clock, notificationLedgerPath })
  p.setSourceConnected(src, true)
  return { p, tick: (ms = 1) => (clock += ms), now: () => clock }
}

test('a repeated exit cannot reorder an unknown row or postpone its expiry', () => {
  const { p, tick, now } = fixture()
  assert.ok(p.ingest({ ...start, ts: now() }))
  const exited = { ...base, state: 'exited', observedAt: tick() }
  assert.ok(p.observeProcess(exited))
  assert.ok(p.ingest({ ...start, sessionId: 'other', ts: tick() }))
  assert.equal(p.observeProcess({ ...exited, observedAt: tick(1200) }), false)
  assert.equal(p.observeProcess({ ...exited, state: 'alive', observedAt: now() }), false)
  assert.deepEqual(p.snapshot().items.map(r => [r.ref, r.status, r.updatedAt]), [
    ['other', 'running', exited.observedAt + 1], ['x', 'unknown', exited.observedAt],
  ])
  tick(86_400_000 - 1201)
  assert.deepEqual(p.snapshot().items.map(r => r.ref), ['other'])
})

test('new turns discard old heartbeats; delayed proofs and stale exits cannot displace a live turn', () => {
  const { p, tick, now } = fixture()
  assert.ok(p.ingest({ ...start, ts: now() }))
  assert.ok(p.observeProcess({ ...base, state: 'alive', observedAt: now() }))
  const next = { ...start, epochId: 'B', ts: tick(31 * 60_000) }
  assert.ok(p.ingest(next))
  assert.equal(p.snapshot().counts.running, 1)
  for (const state of ['alive', 'exited']) {
    assert.equal(p.observeProcess({ ...base, state, observedAt: tick() }), false)
  }
  assert.ok(p.observeProcess({ ...next, state: 'alive', observedAt: tick(100) }))
  for (const state of ['alive', 'exited']) {
    assert.equal(p.observeProcess({ ...next, state, observedAt: now() - 1 }), false)
    assert.equal(p.observeProcess({ ...next, state, observedAt: now() + 1 }), false)
  }
  assert.equal(p.snapshot().counts.running, 1)
  assert.equal(p.snapshot().items.length, 1)
  assert.equal(p.ingest({ ...done, ts: tick() }), false)
  assert.ok(p.observeProcess({ ...next, state: 'exited', observedAt: tick() }))
})

test('equal raw sessions and epochs keep independent event IDs, notices, reads and replay keys', t => {
  const dir = mkdtempSync(join(tmpdir(), 'radar-instance-ledger-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'ledger.json')
  const { p, tick, now } = fixture(path)
  const concurrent = (projection, event, ts, replay = false) => {
    for (const instanceId of ['I', 'J']) {
      assert.ok(projection.ingest({ ...event, instanceId, ts, eventId: event.kind }, { replay }))
    }
  }
  const began = now(), finishedAt = tick()
  concurrent(p, start, began)
  assert.equal(p.snapshot().counts.running, 2)
  concurrent(p, done, finishedAt)
  const rows = p.snapshot().items
  assert.equal(new Set(rows.map(r => r.id)).size, 2)
  assert.equal(p.snapshot().counts.doneUnread, 2)
  const notices = p.drainNotifications()
  assert.equal(notices.length, 2)
  assert.equal(new Set(notices.map(n => n.id)).size, 2)
  for (const row of rows) {
    const n = notices.find(n => n.target.id === row.id)
    assert.equal(n.target.instanceId, row.instanceId)
    assert.equal(n.completion.instanceId, row.instanceId)
    assert.equal(n.completion.id, row.id)
    assert.equal(row.completion.sessionId, 'x')
    assert.equal(row.ref, 'x')
  }
  assert.ok(p.observeSelection({ ...selected, finishedAt, observedAt: tick() }))
  assert.deepEqual(p.snapshot().items.map(r => r.instanceId), ['J'])
  const restarted = fixture(path)
  restarted.tick(10)
  concurrent(restarted.p, start, began)
  concurrent(restarted.p, done, finishedAt)
  assert.deepEqual(restarted.p.snapshot().items.map(r => r.instanceId), ['J'])
  assert.deepEqual(restarted.p.drainNotifications(), [])
  const replayed = fixture(path).p
  concurrent(replayed, start, began, true)
  concurrent(replayed, done, finishedAt, true)
  assert.deepEqual(replayed.snapshot().items, [])
  assert.deepEqual(replayed.drainNotifications(), [])
})

test('pre-delivery selection removes only that instance’s notice, including after redelivery', t => {
  const dir = mkdtempSync(join(tmpdir(), 'radar-pending-ledger-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'ledger.json')
  for (const restarted of [false, true]) {
    const { p, tick } = fixture(path)
    const finishedAt = tick()
    for (const instanceId of ['I', 'J']) assert.ok(p.ingest({ ...done, ts: finishedAt, instanceId }))
    if (!restarted) assert.ok(p.observeSelection({ ...selected, finishedAt, observedAt: tick() }))
    assert.deepEqual(p.drainNotifications().map(n => n.target.instanceId), restarted ? [] : ['J'])
    assert.deepEqual(p.snapshot().items.map(r => r.instanceId), ['J'])
  }
})

test('same-session exit, nested waits and next turns stay scoped to their instance', () => {
  const { p, tick, now } = fixture()
  assert.ok(p.ingest({ ...start, ts: now() }))
  assert.ok(p.ingest({ ...start, instanceId: 'J', epochId: 'B', ts: tick() }))
  assert.equal(p.snapshot().counts.running, 2)
  assert.ok(p.ingest({ ...base, root: false, sessionId: 'child', parentId: 'x', kind: 'needs-answer', state: 'needs-answer', ts: tick() }))
  assert.equal(p.snapshot().items.find(r => r.instanceId === 'J').children, undefined)
  assert.equal(p.snapshot().items.find(r => r.instanceId === 'I').status, 'needs-answer')
  assert.ok(p.observeProcess({ ...base, state: 'exited', observedAt: tick() }))
  assert.equal(p.snapshot().counts.running, 1)
  assert.ok(p.ingest({ ...start, instanceId: 'J', epochId: 'C', ts: tick() }))
  assert.equal(p.snapshot().items.length, 2)
  assert.equal(p.snapshot().counts.running, 1)
  assert.deepEqual(p.drainNotifications(), [])
})

test('no-instance roots and explicit instances never lend each other identity or titles', () => {
  const { p, tick, now } = fixture()
  assert.ok(p.ingest({ ...start, ts: now() }))
  assert.ok(p.ingest({ ...start, instanceId: undefined, ts: now() }))
  assert.equal(p.snapshot().counts.running, 2)
  assert.ok(p.updateTitle(src, 'x', 'legacy source'))
  assert.equal(p.snapshot().items.find(r => r.instanceId === 'I').title, base.title)
  const finishedAt = tick()
  assert.ok(p.ingest({ ...done, instanceId: undefined, ts: finishedAt }))
  assert.equal(p.observeSelection({ ...selected, finishedAt, observedAt: tick() }), false)
  assert.ok(p.observeSelection({ ...selected, instanceId: undefined, finishedAt, observedAt: now() }))
  assert.deepEqual(p.snapshot().items.map(r => r.instanceId), ['I'])
})

test('enhanced DSH snapshots without process or epoch retain exact finish-time selection', () => {
  const { p, tick, now } = fixture()
  p.setSourceConnected('dsh', true)
  const sessionId = 'a'.repeat(64)
  const event = { sessionId, root: true, kind: 'session', state: 'running', runningBy: 'turn', ts: now() }
  assert.ok(p.replaceDshRoots([event], { snapshot: now(), replay: false }))
  const finishedAt = tick()
  assert.ok(p.replaceDshRoots([], { snapshot: tick(), replay: false, finished: [{ sessionId, finishedAt }] }))
  assert.equal(p.snapshot().counts.doneUnread, 1)
  assert.ok(p.observeSelection({ src: 'dsh', sessionId, finishedAt, observedAt: now(), foreground: true, selected: true, loaded: true }))
  assert.equal(p.snapshot().counts.doneUnread, 0)
  assert.deepEqual(p.drainNotifications(), [])
})

test('same-turn process exit only withdraws its own pending question', () => {
  const { p, tick, now } = fixture()
  for (const instanceId of ['I', 'J']) {
    assert.ok(p.ingest({ ...start, instanceId, ts: now() }))
    assert.ok(p.ingest({ ...base, instanceId, kind: 'needs-answer', state: 'needs-answer', requestId: 'ask', ts: now() }))
  }
  assert.equal(p.snapshot().counts.questions, 2)
  assert.equal(p.observeProcess({ ...base, instanceId: undefined, state: 'exited', observedAt: tick() }), false)
  assert.ok(p.observeProcess({ ...base, state: 'exited', observedAt: tick() }))
  assert.equal(p.snapshot().counts.questions, 1)
  assert.deepEqual(p.drainNotifications().map(n => n.target.instanceId), ['J'])
})

test('opaque instance keys cannot collide with raw ids, delimiter lookalikes or desktop mirrors', () => {
  const { p, now } = fixture()
  const ts = now()
  assert.ok(p.ingest({ ...start, sessionId: 'a:b', instanceId: 'c', ts }))
  const [original] = p.snapshot().items
  const lookalike = original.id.slice(src.length + 1)
  assert.ok(p.ingest({ ...start, sessionId: 'a', instanceId: 'b:c', ts }))
  assert.ok(p.ingest({ ...start, sessionId: lookalike, instanceId: undefined, ts }))
  p.setSourceConnected('claude-desktop', true)
  assert.ok(p.ingest({ ...start, sessionId: 'mirror', src: 'claude-desktop', cliSessionId: 'a:b', ts }))
  const { items } = p.snapshot()
  assert.equal(items.length, 3)
  assert.equal(new Set(items.map(r => r.id)).size, 3)
  assert.ok(items.every(r => r.src === src))
  assert.equal(items.find(r => !r.instanceId).ref, lookalike)
})

test('instance-aware snapshot roots and approvals also use independent keys', () => {
  const { p, tick, now } = fixture()
  const sessionId = 'a'.repeat(64)
  const events = ['I', 'J'].map(instanceId => ({ sessionId, root: true, instanceId, epochId: 'A',
    kind: 'session', state: 'running', runningBy: 'turn', ts: now() }))
  p.setSourceConnected('dsh', true)
  p.setSourceConnected('workbuddy', true)
  assert.ok(p.replaceDshRoots(events, { snapshot: now(), replay: false }))
  assert.ok(p.replaceWorkBuddyRoots(events, { observedAt: now() }))
  assert.equal(p.snapshot().counts.running, 4)
  const finishedAt = tick(), snapshot = tick()
  const active = [{ ...events[1], ts: snapshot }]
  const finish = { sessionId, instanceId: 'I', epochId: 'A', finishedAt }
  assert.equal(p.replaceDshRoots(active, { snapshot, replay: false, finished: [{ ...finish, instanceId: undefined }] }), false)
  assert.ok(p.replaceDshRoots(active, { snapshot, replay: false, finished: [finish] }))
  assert.ok(p.observeSelection({ ...selected, src: 'dsh', ...finish, observedAt: now() }))
  assert.equal(p.snapshot().counts.running, 3)
  for (const instanceId of ['I', 'J']) {
    assert.ok(p.ingest({ src: 'workbuddy', sessionId, instanceId, kind: 'session', state: 'needs-approval', requestId: 'same', ts: now() }))
  }
  assert.equal(p.snapshot().counts.approvals, 2)
  assert.ok(p.ingest({ src: 'workbuddy', sessionId, instanceId: 'I', kind: 'wait-cleared', state: 'unknown', requestId: 'same', ts: tick() }))
  assert.equal(p.snapshot().counts.approvals, 1)
  assert.deepEqual(p.drainNotifications().map(n => n.target.instanceId), ['J'])
})

test('WorkBuddy capacity snapshots accept only bounded partial rows and recover atomically', () => {
  const { p, tick, now } = fixture()
  p.setSourceConnected('workbuddy', true)
  const make = (count, at = now()) => Array.from({ length: count }, (_, index) => ({
    sessionId: String(index).padStart(64, '0'), root: true, epochId: `epoch-${index}`,
    ts: at, state: 'running', title: `task-${index}`,
  }))
  assert.ok(p.ingest({ src: 'workbuddy', sessionId: 'approval-root', kind: 'session', state: 'needs-approval',
    requestId: 'approval-request', ts: now() }))
  p.drainNotifications()
  const initial = make(256)

  assert.equal(p.replaceWorkBuddyRoots(make(257), { observedAt: now() }), false,
    'the 257th capacity sentinel is never admitted')
  assert.equal(p.snapshot().counts.running, 0, 'rejected snapshots leave the accepted baseline untouched')
  assert.equal(p.replaceWorkBuddyRoots(initial, { observedAt: now() }), true,
    'a following valid 256-root snapshot is not poisoned by the rejection')
  assert.equal(p.snapshot().counts.running, 256)
  assert.equal(p.snapshot().coverage, undefined)
  assert.equal(p.snapshot().counts.approvals, 1)

  const partial = [
    ...initial.slice(0, 255),
    { sessionId: 'f'.repeat(64), root: true, epochId: 'new-root', ts: tick(), state: 'running',
      title: 'new-root' },
  ]
  assert.equal(p.replaceWorkBuddyRoots(partial, { observedAt: now(),
    coverage: { completeness: 'partial', reason: 'WORKBUDDY_CAPACITY' } }), true)
  assert.equal(p.snapshot().counts.running, 256, 'confirmed roots remain counted')
  assert.deepEqual(p.snapshot().coverage, { completeness: 'partial', reason: 'WORKBUDDY_CAPACITY' })
  assert.equal(p.snapshot().items.find(row => row.ref === initial[255].sessionId)?.status, 'unknown',
    'a previously confirmed root omitted under capacity is unknown, not still counted running')
  assert.equal(p.snapshot().counts.approvals, 1, 'capacity snapshots do not consume approval rows')
  const before = p.snapshot()
  assert.equal(p.replaceWorkBuddyRoots([...partial, { ...partial[0] }], { observedAt: tick(),
    coverage: { completeness: 'partial', reason: 'WORKBUDDY_CAPACITY' } }), false)
  assert.equal(p.snapshot().counts.running, before.counts.running)
  assert.deepEqual(p.snapshot().coverage, before.coverage, 'rejected overflow cannot mutate coverage or rows')

  assert.equal(p.replaceWorkBuddyRoots(initial, { observedAt: now() }), true,
    'a complete snapshot restores the omitted original root within its unchanged freshness window')
  assert.equal(p.snapshot().counts.running, 256)
  assert.equal(p.snapshot().items.find(row => row.ref === initial[255].sessionId)?.status, 'running')
  assert.equal(p.snapshot().coverage, undefined)

  const completion = initial.filter(row => row.sessionId !== initial[0].sessionId).map(row => ({ ...row }))
  completion[0] = { ...completion[0], state: 'done', ts: tick() }
  assert.equal(p.replaceWorkBuddyRoots(completion, { observedAt: now() }), true,
    'a complete under-capacity snapshot recovers from partial mode')
  assert.equal(p.snapshot().coverage, undefined)
  assert.equal(p.snapshot().counts.running, 254)
  assert.equal(p.snapshot().counts.doneUnread, 1)
  assert.equal(p.snapshot().counts.approvals, 1)
  assert.equal(p.drainNotifications().length, 1)
  assert.equal(p.replaceWorkBuddyRoots(completion, { observedAt: now() }), true)
  assert.equal(p.drainNotifications().length, 0, 'repeated terminal snapshots do not redeliver')

  p.setSourceConnected('workbuddy', false, { revoked: true })
  assert.equal(p.snapshot().coverage, undefined, 'revocation clears partial coverage state')
})

test('WorkBuddy unavailable roots recover only from strict same-turn activity after outage', () => {
  const { p, tick, now } = fixture()
  p.setSourceConnected('workbuddy', true)
  const capacity = { completeness: 'partial', reason: 'WORKBUDDY_CAPACITY' }
  const unavailable = { completeness: 'partial', reason: 'WORKBUDDY_UNAVAILABLE' }
  const root = { sessionId: 'a'.repeat(64), root: true, epochId: 'turn-A',
    ts: now(), state: 'running', title: 'root-A' }

  assert.equal(p.replaceWorkBuddyRoots([root], { observedAt: now(), coverage: capacity }), true)
  const outageAt = tick()
  assert.equal(p.replaceWorkBuddyRoots([{ ...root, state: 'unknown' }],
    { observedAt: outageAt, coverage: unavailable }), true)
  assert.equal(p.snapshot().counts.running, 0)
  assert.equal(p.snapshot().items.find(row => row.ref === root.sessionId)?.status, 'unknown')
  assert.deepEqual(p.snapshot().coverage, unavailable)

  const afterFirstFailure = p.snapshot()
  const repeatedOutageAt = tick(100)
  assert.equal(p.replaceWorkBuddyRoots([{ ...root, state: 'unknown' }],
    { observedAt: repeatedOutageAt, coverage: unavailable }), true)
  assert.deepEqual(p.snapshot(), afterFirstFailure,
    'a repeated outage advances only the private recovery fence, not activity time or visible snapshot')
  assert.equal(p.drainNotifications().length, 0, 'repeated outage observations do not notify')

  const unchangedAt = tick()
  assert.equal(p.replaceWorkBuddyRoots([root], { observedAt: unchangedAt, coverage: capacity }), true)
  assert.equal(p.snapshot().counts.running, 0, 'same old activity timestamp cannot recover after process/database outage')
  assert.equal(p.snapshot().items.find(row => row.ref === root.sessionId)?.status, 'unknown')
  assert.deepEqual(p.snapshot().coverage, capacity, 'capacity/unavailable coverage transitions independently of the row')

  const outageBoundaryAt = tick()
  assert.equal(p.replaceWorkBuddyRoots([{ ...root, ts: outageAt }],
    { observedAt: outageBoundaryAt, coverage: capacity }), true)
  assert.equal(p.snapshot().counts.running, 0, 'activity at the outage boundary is not fresh evidence')

  const secondOutageAt = tick(100)
  assert.equal(p.replaceWorkBuddyRoots([{ ...root, state: 'unknown' }],
    { observedAt: secondOutageAt, coverage: unavailable }), true)
  const betweenOutagesAt = tick()
  assert.equal(p.replaceWorkBuddyRoots([{ ...root, ts: outageAt + 1 }],
    { observedAt: betweenOutagesAt, coverage: capacity }), true)
  assert.equal(p.snapshot().counts.running, 0, 'pre-second-outage activity does not clear a newer unknown boundary')

  const freshAt = tick()
  const recovered = { ...root, ts: freshAt }
  assert.equal(p.replaceWorkBuddyRoots([recovered], { observedAt: freshAt, coverage: capacity }), true)
  assert.equal(p.snapshot().counts.running, 1, 'strictly newer same-epoch evidence restores this root')
  assert.equal(p.snapshot().items.find(row => row.ref === root.sessionId)?.status, 'running')
  assert.deepEqual(p.snapshot().coverage, capacity)

  const generic = { sessionId: 'c'.repeat(64), root: true, epochId: 'generic-turn',
    ts: tick(), state: 'running', title: 'generic' }
  assert.equal(p.replaceWorkBuddyRoots([recovered, generic], { observedAt: now() }), true)
  const genericUnknownAt = tick()
  assert.equal(p.replaceWorkBuddyRoots([recovered, { ...generic, state: 'unknown' }],
    { observedAt: genericUnknownAt }), true)
  const genericFreshAt = tick()
  assert.equal(p.replaceWorkBuddyRoots([recovered, { ...generic, ts: genericFreshAt }],
    { observedAt: genericFreshAt }), true)
  assert.equal(p.snapshot().counts.running, 1, 'a generic unknown row has no WorkBuddy outage provenance')
  assert.equal(p.snapshot().items.find(row => row.ref === generic.sessionId)?.status, 'unknown')

  assert.equal(p.replaceWorkBuddyRoots([recovered], { observedAt: tick(), coverage: capacity }), true)
  assert.equal(p.snapshot().counts.running, 1, 'a repeated poll does not multiply the recovered root')
  const second = { sessionId: 'b'.repeat(64), root: true, epochId: 'turn-B',
    ts: tick(), state: 'running', title: 'root-B' }
  assert.equal(p.replaceWorkBuddyRoots([recovered, second], { observedAt: now(), coverage: capacity }), true)
  assert.equal(p.snapshot().counts.running, 2)

  const firstFinish = tick()
  const firstDone = { ...recovered, state: 'done', ts: firstFinish }
  assert.equal(p.replaceWorkBuddyRoots([firstDone, second], { observedAt: now(), coverage: capacity }), true)
  assert.equal(p.snapshot().counts.running, 1)
  assert.equal(p.drainNotifications().length, 1, 'the recovered turn finishes once')
  assert.equal(p.replaceWorkBuddyRoots([firstDone, second], { observedAt: tick(), coverage: capacity }), true)
  assert.equal(p.drainNotifications().length, 0, 'repeated terminal evidence does not redeliver')

  const secondFinish = tick()
  const secondDone = { ...second, state: 'done', ts: secondFinish }
  assert.equal(p.replaceWorkBuddyRoots([firstDone, secondDone], { observedAt: now(), coverage: capacity }), true)
  assert.equal(p.snapshot().counts.running, 0)
  assert.equal(p.drainNotifications().length, 1, 'the other root has an independent terminal notice')
  assert.equal(p.replaceWorkBuddyRoots([firstDone, secondDone], { observedAt: tick(), coverage: capacity }), true)
  assert.equal(p.drainNotifications().length, 0)

  const nextTurnAt = tick()
  const nextTurn = { ...second, epochId: 'turn-C', ts: nextTurnAt }
  assert.equal(p.replaceWorkBuddyRoots([firstDone, nextTurn], { observedAt: nextTurnAt }), true)
  assert.equal(p.snapshot().counts.running, 1, 'a newer turn is independently admitted')
  assert.equal(p.replaceWorkBuddyRoots([firstDone, secondDone], { observedAt: tick() }), true)
  assert.equal(p.snapshot().counts.running, 1, 'a prior turn snapshot cannot displace the new turn')
  assert.equal(p.drainNotifications().length, 0, 'the old turn cannot create another completion notice')
})

test('WorkBuddy partial coverage is independent of visible row count and clears atomically', () => {
  for (const count of [0, 1, 255, 256]) {
    const { p, tick, now } = fixture()
    p.setSourceConnected('workbuddy', true)
    const rows = Array.from({ length: count }, (_, index) => ({
      sessionId: String(index + 1).padStart(64, '0'), root: true, epochId: `epoch-${index}`,
      ts: now(), state: 'running', title: `task-${index}`,
    }))
    const partial = { completeness: 'partial', reason: 'WORKBUDDY_CAPACITY' }
    assert.equal(p.replaceWorkBuddyRoots(rows, { observedAt: now(), coverage: partial }), true, `${count} partial roots accepted`)
    assert.equal(p.snapshot().counts.running, count, `${count} verified roots remain counted`)
    assert.deepEqual(p.snapshot().coverage, partial, `${count} roots still expose source-level coverage`)

    if (count === 1) {
      assert.equal(p.replaceWorkBuddyRoots([], { observedAt: tick(), coverage: partial }), true,
        'an empty partial result remains an explicit incomplete snapshot')
      assert.equal(p.snapshot().counts.running, 0)
      assert.deepEqual(p.snapshot().coverage, partial)
      assert.equal(p.snapshot().items[0].status, 'unknown', 'omitted activity is unknown, not completed')
      assert.deepEqual(p.drainNotifications(), [], 'omission never manufactures a completion')
      assert.equal(p.replaceWorkBuddyRoots(rows, { observedAt: now(), coverage: partial }), true,
        'capacity-only unknown recovers from the same still-fresh root')
      assert.equal(p.snapshot().counts.running, 1)
    }

    assert.equal(p.replaceWorkBuddyRoots(rows, { observedAt: now() }), true,
      `${count} identical rows can become complete when truncation clears`)
    assert.equal(p.snapshot().counts.running, count)
    assert.equal(p.snapshot().coverage, undefined)
  }
})

test('WorkBuddy outage recovery fences survive capacity omission in either order', () => {
  const runCase = capacityFirst => {
    const { p, tick, now } = fixture()
    p.setSourceConnected('workbuddy', true)
    const capacity = { completeness: 'partial', reason: 'WORKBUDDY_CAPACITY' }
    const unavailable = { completeness: 'partial', reason: 'WORKBUDDY_UNAVAILABLE' }
    const root = { sessionId: (capacityFirst ? 'd' : 'e').repeat(64), root: true,
      epochId: `stable-${capacityFirst}`, ts: now(), state: 'running', title: 'tracked' }
    assert.equal(p.replaceWorkBuddyRoots([root], { observedAt: now() }), true)
    const originalTurnKey = p.snapshot().items.find(item => item.ref === root.sessionId).turnKey
    if (capacityFirst) {
      assert.equal(p.replaceWorkBuddyRoots([], { observedAt: tick(), coverage: capacity }), true)
      assert.equal(p.snapshot().items[0].status, 'unknown')
    }
    const firstFailure = tick()
    assert.equal(p.replaceWorkBuddyRoots([{ ...root, state: 'unknown' }],
      { observedAt: firstFailure, coverage: unavailable }), true)
    const secondFailure = tick()
    assert.equal(p.replaceWorkBuddyRoots([{ ...root, state: 'unknown' }],
      { observedAt: secondFailure, coverage: unavailable }), true)
    if (!capacityFirst) {
      assert.equal(p.replaceWorkBuddyRoots([], { observedAt: tick(), coverage: capacity }), true)
      assert.equal(p.snapshot().items[0].status, 'unknown')
    }
    const stale = { ...root, state: 'running' }
    assert.equal(p.replaceWorkBuddyRoots([stale], { observedAt: tick() }), true)
    assert.equal(p.snapshot().counts.running, 0,
      'capacityUnknown cannot bypass the latest outage fence with old activity')
    assert.equal(p.snapshot().items[0].status, 'unknown')
    assert.deepEqual(p.drainNotifications(), [])

    const freshAt = tick()
    assert.equal(p.replaceWorkBuddyRoots([{ ...root, ts: freshAt }],
      { observedAt: freshAt, coverage: capacity }), true)
    assert.equal(p.snapshot().counts.running, 1, 'strict same-epoch evidence recovers after capacity omission')
    assert.equal(p.snapshot().items.find(item => item.ref === root.sessionId).turnKey, originalTurnKey,
      'capacity/outage recovery keeps the original public epoch')
    const finishAt = tick()
    assert.equal(p.replaceWorkBuddyRoots([{ ...root, state: 'done', ts: finishAt }],
      { observedAt: finishAt }), true)
    assert.equal(p.drainNotifications().length, 1)
    assert.equal(p.replaceWorkBuddyRoots([{ ...root, state: 'done', ts: finishAt }],
      { observedAt: tick() }), true)
    assert.equal(p.drainNotifications().length, 0, 'the recovered epoch notifies exactly once')
  }
  runCase(true)
  runCase(false)
})

test('WorkBuddy full-active capacity identity fences preserve epoch across repeated outages', () => {
  const runCase = capacityFirst => {
    const { p, tick, now } = fixture()
    p.setSourceConnected('workbuddy', true)
    const capacity = { completeness: 'partial', reason: 'WORKBUDDY_CAPACITY' }
    const unavailable = { completeness: 'partial', reason: 'WORKBUDDY_UNAVAILABLE' }
    const original = { sessionId: 'f'.repeat(64), root: true, epochId: `full-${capacityFirst}`,
      ts: now(), state: 'running', title: 'evicted' }
    assert.equal(p.replaceWorkBuddyRoots([original], { observedAt: now() }), true)
    const turnKey = p.snapshot().items.find(item => item.ref === original.sessionId).turnKey
    const fillers = Array.from({ length: 256 }, (_, index) => ({ sessionId: `${index.toString(16).padStart(2, '0')}${'a'.repeat(62)}`,
      root: true, epochId: `filler-${capacityFirst}-${index}`, ts: now(), state: 'running', title: `filler-${index}` }))
    const fence = [{ sessionId: original.sessionId, epochId: original.epochId, ts: original.ts }]
    const withFences = (rows, identities) => Object.defineProperty(rows, 'identityFences', { value: identities, configurable: true })
    const applyCapacity = () => p.replaceWorkBuddyRoots(withFences(fillers, fence), { observedAt: tick(), coverage: capacity })
    const beforeReject = p.snapshot()
    assert.equal(p.replaceWorkBuddyRoots(withFences(fillers, [{ ...fence[0], epochId: 'untrusted-epoch' }]),
      { observedAt: tick(), coverage: capacity }), false, 'a guessed or mismatched fence epoch is rejected')
    assert.deepEqual(p.snapshot(), beforeReject, 'rejected identity metadata cannot mutate the accepted baseline')
    assert.deepEqual(p.drainNotifications(), [], 'a rejected fence cannot enqueue a completion')
    const failTwice = () => {
      for (let index = 0; index < 2; index++) {
        const outageRows = fillers.map(row => ({ ...row, state: 'unknown' }))
        assert.equal(p.replaceWorkBuddyRoots(withFences(outageRows, fence),
          { observedAt: tick(), coverage: unavailable }), true)
      }
    }
    if (capacityFirst) {
      assert.equal(applyCapacity(), true)
      assert.equal(p.snapshot().items.find(item => item.ref === original.sessionId)?.status, 'unknown')
      assert.equal(p.snapshot().counts.running, 256)
      failTwice()
    } else {
      assert.equal(p.replaceWorkBuddyRoots([{ ...original, state: 'unknown' }],
        { observedAt: tick(), coverage: unavailable }), true)
      assert.equal(p.replaceWorkBuddyRoots([{ ...original, state: 'unknown' }],
        { observedAt: tick(), coverage: unavailable }), true)
      assert.equal(applyCapacity(), true)
    }
    const oldSnapshot = p.snapshot()
    assert.equal(p.replaceWorkBuddyRoots(withFences(fillers, fence), { observedAt: tick(), coverage: capacity }), true)
    assert.equal(p.snapshot().items.find(item => item.ref === original.sessionId)?.status, 'unknown',
      'capacity and repeated outages cannot recover the root from old activity')
    assert.equal(p.snapshot().counts.running, capacityFirst ? 0 : 256,
      'other confirmed live roots remain independent of the evicted root fence')
    assert.deepEqual(p.drainNotifications(), [])
    const freshAt = tick()
    assert.equal(p.replaceWorkBuddyRoots([{ ...original, ts: freshAt }], { observedAt: freshAt, coverage: capacity }), true)
    assert.equal(p.snapshot().counts.running, 1, 'strict same-epoch activity recovers from the independent fence')
    assert.equal(p.snapshot().items.find(item => item.ref === original.sessionId)?.turnKey, turnKey)
    const finishAt = tick()
    assert.equal(p.replaceWorkBuddyRoots([{ ...original, state: 'done', ts: finishAt }], { observedAt: finishAt }), true)
    const notice = p.drainNotifications()
    assert.equal(notice.length, 1, 'completion is emitted exactly once after recovery')
    assert.equal(notice[0].completion.turnKey, turnKey)
    assert.equal(p.replaceWorkBuddyRoots([{ ...original, state: 'done', ts: finishAt }], { observedAt: tick() }), true)
    assert.equal(p.drainNotifications().length, 0)
    assert.notDeepEqual(oldSnapshot.items.find(item => item.ref === original.sessionId)?.status, 'running')
  }
  runCase(true)
  runCase(false)
})
