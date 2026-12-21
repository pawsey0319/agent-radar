import { appendFile, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRuntime, memoryConsentStore } from '../src/runtime.js'
import { createStandaloneProjection } from '../../radar-core/src/standalone-projection.js'
import { createDuMateAdapter } from '../src/providers/dumate.js'
import { projectionFixture, select } from './fixtures/providers.mjs'

let seq = 0
const line = (type, properties) => `${new Date(1_800_000_000_000 + ++seq).toISOString()}\tDEBUG\t[AgtEvent]\t-\tevent: ${JSON.stringify({ type, properties })}\n`
const metadata = (id, parentID, title) => line('session.updated', { info: { id, parentID, is_subagent: !!parentID, title, summary: 'private sample' } })
const busy = (sessionID) => line('session.status', { sessionID, status: { type: 'busy' } })
async function until(fn) {
  for (let i = 0; i < 100; i++) { if (fn()) return; await delay(10) }
  assert.fail('timed out waiting for log reader')
}
async function setup(t, legacy = false) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'dumate-test-')))
  const path = join(dir, 'AgtEvent.log')
  const adapter = createDuMateAdapter({ logDirectory: dir, intervalMs: 5,
    installedProbe: () => ({ installed: true, version: 'fixture' }), runningProbe: () => false })
  const trace = projectionFixture()
  const real = createStandaloneProjection({ now: () => 1_800_000_000_000 + seq })
  const notices = []
  const projection = { ...trace, snapshot: real.snapshot, drainNotifications: real.drainNotifications,
    ingest(event, meta) { trace.ingest(event, meta); real.ingest(event, meta) },
    setSourceConnected(src, online) { trace.setSourceConnected(src, online); real.setSourceConnected(src, online) } }
  const store = memoryConsentStore()
  if (legacy) store.save('dumate', { status: 'active', contribs: [], scope: { version: 'fixture', ...adapter.legacyPlan() } })
  const runtime = createRuntime({ adapters: [adapter], projection, store, onNotifications: (batch) => notices.push(...batch) })
  t.after(async () => { await runtime.stop(); await rm(dir, { recursive: true, force: true }) })
  return { dir, path, adapter, projection, runtime, notices }
}

test('DuMate preserves lineage and rotates without treating historical/idle/orphan signals as success', async (t) => {
  const { dir, path, projection, runtime, notices } = await setup(t)
  await writeFile(path, metadata('root') + metadata('child', 'root') + busy('root'))
  const rows = await runtime.start()
  assert.equal(projection.events.length, 0)
  assert.deepEqual(rows.find((r) => r.src === 'dumate').plan.writes, [])
  await runtime.connect([select(rows, 'dumate')])
  await until(() => projection.events.length >= 3)
  assert.ok(projection.events.every(([, m]) => m.replay))
  assert.equal(runtime.feed().items.length, 0)
  assert.deepEqual(notices, [])
  const archive = join(dir, 'AgtEvent-2026-12-11T12-00-00.log')
  await rename(path, archive)
  const half = busy('child')
  await writeFile(path, half.slice(0, -8))
  await delay(35)
  assert.ok(!projection.events.some(([e]) => e.sessionId === 'child' && e.state === 'running'))
  await appendFile(path, half.slice(-8) + busy('root') + busy('orphan'))
  await until(() => runtime.feed().items[0]?.children?.length === 1)
  assert.deepEqual(runtime.feed().items.map((r) => r.id), ['dumate:root'])
  assert.equal(runtime.feed().items[0].children[0].id, 'dumate:child')
  await appendFile(path,
    line('question.asked', { sessionID: 'child', id: 'req1', questions: [{ question: 'private sample' }] }) +
    busy('child') + line('question.replied', { sessionID: 'child', requestID: 'not-req1' }))
  await until(() => runtime.feed().items[0]?.status === 'needs-answer')
  assert.equal(notices.length, 1)
  await appendFile(path,
    line('question.replied', { sessionID: 'child', requestID: 'req1' }) +
    line('session.idle', { sessionID: 'child' }) + line('session.turn.completed', { sessionID: 'root' }) +
    line('session.turn.completed', { sessionID: 'root', status: 'completed' }) + busy('root'))
  await until(() => projection.events.some(([e]) => e.kind === 'session-start'))
  const events = projection.events.map(([e]) => e)
  assert.ok(events.some((e) => e.sessionId === 'child' && e.parentId === 'root' && e.state === 'running'))
  assert.ok(events.some((e) => e.sessionId === 'orphan' && e.root !== true))
  assert.equal(events.filter((e) => e.kind === 'wait-cleared').length, 1)
  assert.equal(events.filter((e) => e.state === 'done').length, 1)
  assert.doesNotMatch(JSON.stringify(events), /private sample/)
  assert.equal((await runtime.revoke('dumate')).authorized, false)
  assert.deepEqual(projection.links, [['dumate', true], ['dumate', false]])
})

test('DuMate simultaneous roots, nested wait, cancellation, idle and return to work retain separate counts', async (t) => {
  const { path, runtime, notices } = await setup(t)
  await writeFile(path, metadata('a') + metadata('b') + metadata('child', 'a'))
  await runtime.connect([select(await runtime.start(), 'dumate')])
  const status = id => runtime.feed().items.find(item => item.ref === id)?.status
  await appendFile(path, busy('a') + busy('b') + busy('child'))
  await until(() => runtime.feed().items.some(item => item.children?.length))
  assert.equal(runtime.feed().counts.running, 2)
  assert.equal(runtime.feed().items.length, 2)
  await appendFile(path, line('question.asked', { sessionID: 'child', id: 'q' }))
  await until(() => status('a') === 'needs-answer')
  assert.equal(runtime.feed().counts.running, 1)
  assert.equal(runtime.feed().counts.questions, 1)
  await appendFile(path, line('session.turn.completed', { sessionID: 'a', status: 'cancelled' }) + line('session.idle', { sessionID: 'b' }))
  await until(() => status('a') === 'canceled' && status('b') === 'unknown')
  assert.equal(runtime.feed().counts.running + runtime.feed().counts.questions + runtime.feed().counts.doneUnread, 0)
  assert.equal(notices.length, 2)
  assert.ok(notices.every(notice => !notice.completion))
  await appendFile(path, busy('a') + busy('b'))
  await until(() => runtime.feed().counts.running === 2)
  assert.equal(runtime.feed().counts.questions, 0)
  assert.equal(notices.length, 2)
})

test('DuMate notifies exactly once per explicit root result and targets the correct turn, not idle or children', async t => {
  const { path, runtime, notices } = await setup(t)
  const end = (sessionID, status) => line('session.turn.completed', { sessionID, status })
  await writeFile(path, metadata('a') + metadata('b') + metadata('child', 'a'))
  await runtime.connect([select(await runtime.start(), 'dumate')])
  await appendFile(path, busy('a') + busy('b') + busy('child') + end('child', 'success'))
  await until(() => runtime.feed().items.some(r => r.children?.[0]?.status === 'done'))
  assert.equal(runtime.feed().counts.running, 2)
  assert.deepEqual(notices, [])
  const done = end('a', 'completed'), failed = end('b', 'failed')
  await appendFile(path, done + done + failed + failed + line('session.idle', { sessionID: 'b' }))
  await until(() => notices.length >= 2)
  const verify = (i, id, status) => {
    const row = runtime.feed().items.find(r => r.id === `dumate:${id}`)
    assert.equal(row.status, status)
    assert.deepEqual(notices[i].target, { id: row.id, status, updatedAt: row.finishedAt, turnKey: row.turnKey },
      'the completion reminder remains pinned to this explicit root turn')
    assert.deepEqual(notices[i].completion, status === 'done' ? { src: 'dumate', id: row.id,
      finishedAt: row.finishedAt, turnKey: row.turnKey } : undefined)
  }
  verify(0, 'a', 'done'); verify(1, 'b', 'failed')
  assert.equal(runtime.feed().counts.running, 0)
  await appendFile(path, busy('b') + line('session.idle', { sessionID: 'b' }) + busy('a'))
  await until(() => runtime.feed().counts.running === 1 && runtime.feed().counts.failed === 0)
  assert.equal(notices.length, 2)
  await appendFile(path, end('a', 'success'))
  await until(() => notices.length >= 3)
  verify(2, 'a', 'done')
  assert.equal(new Set(notices.map(n => n.id)).size, 3)
  assert.equal(notices.length, 3)
  assert.doesNotMatch(JSON.stringify(notices), /private sample/)
})

test('DuMate startup history is silent across batches; symlinks are not read', async (t) => {
  const { dir, path, projection, runtime } = await setup(t)
  const foreign = join(dir, 'other.txt')
  await writeFile(foreign, metadata('foreign'))
  await symlink(foreign, path)
  assert.equal((await runtime.start()).find((r) => r.src === 'dumate').reason, 'PERMISSION_DENIED')
  await rm(path)
  await writeFile(path, metadata('root') + Array.from({ length: 300 }, () => busy('root')).join(''))
  await runtime.connect([select(await runtime.discover(), 'dumate')])
  await until(() => projection.events.length === 301)
  assert.ok(projection.events.every(([, m]) => m.replay))
  await appendFile(path, busy('root'))
  await until(() => projection.events.length === 302)
  assert.equal(projection.events.at(-1)[1].replay, false)
  assert.ok(projection.events.every(([e]) => e.sessionId === 'root'))
})

test('DuMate uses only authorized session metadata titles across rotation, renames and out-of-order observations', async t => {
  const { dir, path, projection, runtime, notices } = await setup(t)
  const stale = metadata('a', undefined, '过时标题')
  const archive = join(dir, 'AgtEvent-2026-12-12T12-00-00.log')
  await writeFile(archive, metadata('a', undefined, '同名') + metadata('b', undefined, '同名'))
  await writeFile(path, metadata('child', 'a', '子会话') + metadata('c'))
  const rows = await runtime.start()
  assert.match(rows.find(row => row.src === 'dumate').plan.risks.join(' '), /标题/u)
  await runtime.connect([select(rows, 'dumate')])
  await appendFile(path, busy('a') + busy('b') + busy('child') + busy('c'))
  const item = id => runtime.feed().items.find(row => row.ref === id)
  await until(() => runtime.feed().counts.running === 3)
  assert.equal(item('a').title, '同名'); assert.equal(item('b').title, '同名')
  assert.equal(item('a').children[0].title, '子会话')
  assert.equal(item('c').title, 'DuMate · 无标题')
  const long = '🚀'.repeat(100)
  await appendFile(path, line('session.updated', { sessionID: 'a', info: { id: 'b', is_subagent: false, title: '串名' } }) +
    metadata('a', undefined, '\u001b[31m更新\u202e\t标题 sk-synthetic123456 ' + long) + stale +
    line('message.updated', { sessionID: 'c', info: { id: 'c', title: '消息正文' } }) +
    metadata('c', undefined, '/Users/fixture/private/file.txt') + busy('a') + busy('c') +
    line('session.turn.completed', { sessionID: 'a', status: 'completed', title: '结果正文' }))
  await until(() => notices.length === 1)
  const title = item('a').title
  assert.match(title, /^更新 标题 <redacted> 🚀/u)
  assert.equal(Array.from(title).length, 80)
  assert.equal(notices[0].title, title)
  assert.equal(item('b').title, '同名'); assert.equal(item('c').title, 'DuMate · 无标题')
  assert.doesNotMatch(JSON.stringify([projection.events, notices]), /串名|过时标题|sk-synthetic|消息正文|结果正文|private|\u202e/u)
  await appendFile(path, line('session.updated', { info: { id: 'b', title: '' } }) + busy('b'))
  await until(() => item('b').title === 'DuMate · 无标题')
  assert.equal(item('a').title, title)
})

test('DuMate legacy status-only grant still connects without exposing names', async t => {
  const { path, runtime, projection } = await setup(t, true)
  await writeFile(path, metadata('a', undefined, '未授权标题'))
  const resumed = (await runtime.start()).find(row => row.src === 'dumate')
  assert.equal(resumed.state, 'connected')
  assert.doesNotMatch(resumed.plan.risks.join(' '), /标题/u)
  await appendFile(path, busy('a'))
  await until(() => runtime.feed().counts.running === 1)
  assert.doesNotMatch(JSON.stringify([runtime.feed(), projection.events]), /未授权标题/u)
})
