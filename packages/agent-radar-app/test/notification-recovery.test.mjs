import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createRuntime } from '../src/runtime.js'
import { createStandaloneProjection } from '../../radar-core/src/standalone-projection.js'

const providers = ['codex', 'claude-code', 'dumate', 'claude-desktop']

async function fixture(t, ids) {
  const dir = mkdtempSync(join(tmpdir(), 'radar-recovery-'))
  const path = join(dir, 'ledger')
  let time = 1_800_000_000_000
  const now = () => time
  const notices = [], live = new Map()
  const adapters = ids.map(id => ({
    id, detect: () => ({ installed: true, running: true, version: 'fixture' }),
    plan: () => ({ reads: [], writes: [], dialogs: [], risks: [] }),
    apply: () => [], revoke() {}, capabilities: () => [], invoke() {},
    subscribe(_cursor, emit, ctx) {
      live.set(id, { emit, ctx })
      return { unsubscribe() { live.delete(id) } }
    },
  }))
  const projection = createStandaloneProjection({ now, notificationLedgerPath: path,
    ttlBySource: Object.fromEntries(ids.map(id => [id, { doneMs: 50 }])) })
  const runtime = createRuntime({ now, adapters, projection, onNotifications: batch => notices.push(...batch) })
  t.after(async () => { await runtime.stop(); rmSync(dir, { recursive: true, force: true }) })
  const connect = async () => {
    const rows = await runtime.discover()
    const choices = rows.filter(r => ids.includes(r.src) && !r.authorized)
    const connected = await runtime.connect(choices.map(({ src, plan }) => ({ src, planId: plan.planId, allow: true })))
    for (const id of ids) assert.equal(connected.find(r => r.src === id).state, 'connected')
  }
  await runtime.start()
  await connect()
  const emit = (id, state, extra = {}) => {
    const event = { sessionId: 'same-id', root: true, title: id, kind: 'session', state, ts: ++time, ...extra }
    assert.ok(live.get(id).emit(event, { replay: false }))
  }
  const ask = () => emit('workbuddy', 'needs-approval', { root: false, requestId: 'fixture' })
  return { runtime, notices, live, emit, ask, connect, now, advance: ms => { time += ms },
    block: () => mkdirSync(path), restore: () => rmdirSync(path) }
}

for (const id of providers) {
  for (const mode of ['new-turn', 'revoke', 'reconnect', 'expired', 'retry']) {
    test(`${id}: ledger recovery via WorkBuddy after ${mode}`, async t => {
      const f = await fixture(t, [id, 'workbuddy'])
      f.emit(id, 'running')
      f.block()
      f.emit(id, 'done')
      assert.equal(f.runtime.feed().counts.doneUnread, 1)
      assert.deepEqual(f.notices, [])
      if (mode === 'new-turn') {
        const kind = ['claude-code', 'dumate'].includes(id) ? 'session-start' : 'turn-start'
        f.emit(id, 'running', { kind, epochId: 'next' })
        assert.equal(f.runtime.feed().counts.running, 1)
        assert.equal(f.runtime.feed().counts.doneUnread, 0)
      } else if (mode === 'revoke') {
        await f.runtime.revoke(id)
        assert.deepEqual(f.runtime.feed().items, [])
      } else if (mode === 'reconnect') {
        f.live.get(id).ctx.disconnect('OFFLINE')
        await f.connect()
      } else if (mode === 'expired') f.advance(50)
      f.restore()
      f.ask()
      assert.deepEqual(f.notices.map(n => n.src), mode === 'retry' ? [id, 'workbuddy'] : ['workbuddy'])
      assert.equal(f.runtime.feed().counts.approvals, 1)
      if (mode === 'new-turn') {
        f.emit(id, 'done', { epochId: 'next' })
        assert.deepEqual(f.notices.map(n => n.src), ['workbuddy', id])
        assert.equal(f.notices.at(-1).completion.finishedAt, f.now())
      }
      f.emit('workbuddy', 'needs-approval', { root: false, requestId: 'second' })
      assert.equal(f.notices.filter(n => n.src === id).length, ['retry', 'new-turn'].includes(mode) ? 1 : 0)
    })
  }
}

for (const mode of ['disconnect', 'revoke']) {
  test(`${mode} prevents an immediate foreign drain before asynchronous cleanup`, async t => {
    const f = await fixture(t, ['codex', 'workbuddy'])
    f.block()
    f.emit('codex', 'done')
    assert.deepEqual(f.notices, [])
    f.restore()
    const cleanup = mode === 'revoke' ? f.runtime.revoke('codex') : f.live.get('codex').ctx.disconnect('OFFLINE')
    f.ask()
    assert.deepEqual(f.notices.map(n => n.src), ['workbuddy'])
    await cleanup
  })
}

test('shutdown does not flush pending notices through a different source detaching first', async t => {
  const f = await fixture(t, ['claude-code', 'codex'])
  f.block()
  f.emit('codex', 'done')
  f.restore()
  await f.runtime.stop()
  assert.deepEqual(f.notices, [])
})

test('a retried child question matches the current parent row', async t => {
  const f = await fixture(t, ['dumate', 'workbuddy'])
  f.emit('dumate', 'running', { epochId: 'turn-1' })
  f.block()
  const child = { root: false, sessionId: 'child', parentId: 'same-id', requestId: 'question-1' }
  f.emit('dumate', 'needs-answer', child)
  const initial = f.runtime.feed().items[0]
  assert.equal(initial.status, 'needs-answer')
  f.emit('dumate', 'running', { epochId: 'turn-1' })
  const current = f.runtime.feed().items[0]
  assert.equal(current.status, 'needs-answer')
  assert.ok(current.updatedAt > initial.updatedAt)
  assert.deepEqual(f.notices, [])
  f.restore()
  f.ask()
  assert.deepEqual(f.notices.map(n => n.src), ['dumate', 'workbuddy'])
  const { target } = f.notices[0]
  assert.deepEqual(target, { id: current.id, status: current.status, turnKey: current.turnKey, updatedAt: current.updatedAt })
  f.emit('dumate', 'running', { epochId: 'turn-1' })
  assert.equal(f.notices.filter(n => n.src === 'dumate').length, 1)
})

test('a cleared child question does not notify after ledger recovery', async t => {
  const f = await fixture(t, ['dumate', 'workbuddy'])
  f.emit('dumate', 'running', { epochId: 'turn-1' })
  f.block()
  const child = { root: false, sessionId: 'child', parentId: 'same-id', requestId: 'question-1' }
  f.emit('dumate', 'needs-answer', child)
  assert.equal(f.runtime.feed().items[0].status, 'needs-answer')
  f.emit('dumate', 'unknown', { ...child, kind: 'wait-cleared' })
  assert.equal(f.runtime.feed().items[0].status, 'running')
  f.restore()
  f.ask()
  assert.deepEqual(f.notices.map(n => n.src), ['workbuddy'])
})

for (const first of ['dsh', 'workbuddy']) {
  test(`explicit revoke ${first} preserves the other source, even after DSH goes offline`, async t => {
    const f = await fixture(t, ['dsh', 'workbuddy'])
    const other = first === 'dsh' ? 'workbuddy' : 'dsh'
    const { ctx } = f.live.get('dsh')
    const snapshot = f.now()
    assert.ok(ctx.replaceActiveRoots([{ sessionId: 'a'.repeat(64), root: true, title: 'private', kind: 'session',
      state: 'running', runningBy: 'turn', ts: snapshot }], { replay: false, cursor: { transport: 'active-roots-v1', snapshot } }))
    f.ask()
    if (first === 'dsh') {
      ctx.disconnect('OFFLINE')
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(f.runtime.feed().items.find(item => item.src === 'dsh').status, 'stale')
    }
    await f.runtime.revoke(first)
    assert.deepEqual(f.runtime.feed().items.map(item => item.src), [other])
    await f.runtime.revoke(other)
    assert.deepEqual(f.runtime.feed().items, [])
    assert.deepEqual(f.notices.map(n => n.src), ['workbuddy'])
  })
}

test('revocation fences an immediate foreign drain and preserves previously delivered identities', async t => {
  const f = await fixture(t, ['codex', 'workbuddy'])
  f.emit('codex', 'done', { eventId: 'already-delivered' })
  await f.runtime.revoke('codex')
  await f.connect()
  f.emit('codex', 'done', { eventId: 'already-delivered' })
  assert.equal(f.notices.length, 1)
  await f.runtime.revoke('codex')
  await f.connect()
  f.emit('codex', 'running')
  const revoke = f.runtime.revoke('codex')
  f.ask()
  assert.deepEqual(f.runtime.feed().items.map(item => item.src), ['workbuddy'])
  await revoke
  assert.deepEqual(f.notices.map(n => n.src), ['codex', 'workbuddy'])
})
