import { appendFile, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRuntime } from '../src/runtime.js'
import { createStandaloneProjection } from '../../radar-core/src/standalone-projection.js'
import { createDuMateAdapter } from '../src/providers/dumate.js'
import { projectionFixture, select } from './fixtures/providers.mjs'

let seq = 0
const line = (type, properties) => `${new Date(1_800_000_000_000 + ++seq).toISOString()}\tDEBUG\t[AgtEvent]\t-\tevent: ${JSON.stringify({ type, properties })}\n`
const metadata = (id, parentID) => line('session.updated', { info: { id, parentID, is_subagent: !!parentID, title: 'private sample' } })
const busy = (sessionID) => line('session.status', { sessionID, status: { type: 'busy' } })
async function until(fn) {
  for (let i = 0; i < 100; i++) { if (fn()) return; await delay(10) }
  assert.fail('timed out waiting for log reader')
}
async function setup(t) {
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
  const runtime = createRuntime({ adapters: [adapter], projection, onNotifications: (batch) => notices.push(...batch) })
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
