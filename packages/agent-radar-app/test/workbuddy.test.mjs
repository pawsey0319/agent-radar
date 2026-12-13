import assert from 'node:assert/strict'
import { appendFile, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { createStandaloneProjection } from '../../radar-core/src/standalone-projection.js'
import { createRuntime } from '../src/runtime.js'
import { createWorkBuddyAdapter, parseWorkBuddyAuditLine } from '../src/providers/workbuddy.js'
import { select } from './fixtures/providers.mjs'

const base = new Date(2026, 11, 11, 11).getTime()
const event = (suffix, t = 0, decision = 'info', category = 'file-safety') => JSON.stringify({
  category, eventType: `${category}.${suffix}`, decision, timestamp: base + t, sessionId: 'fixture-session', toolCallId: 'fixture-request',
  commandPreview: 'SECRET_SAMPLE', messageParams: { paths: ['/outside/secret'] },
}) + '\n'
async function until(fn) {
  for (let i = 0; i < 100; i++) { if (fn()) return; await delay(10) }
  assert.fail('timed out waiting for audit observer')
}

async function setup(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'workbuddy-test-')))
  const path = join(dir, '2026-12-11.jsonl')
  const core = createStandaloneProjection({ now: () => base + 100 })
  const trace = [], notices = []
  const projection = { ...core, ingest(event, meta) { trace.push([event, meta]); return core.ingest(event, meta) } }
  const adapter = createWorkBuddyAdapter({ auditDirectory: dir, now: () => new Date(base),
    installedProbe: () => ({ installed: true, version: 'fixture' }), runningProbe: () => true, pollMs: 5 })
  const runtime = createRuntime({ adapters: [adapter], projection, onNotifications: (batch) => notices.push(...batch) })
  t.after(async () => { await runtime.stop(); await rm(dir, { recursive: true, force: true }) })
  return { dir, path, trace, notices, runtime }
}

test('only explicitly observed approval requests and matching outcome-shaped records are eligible; no terminal inference', () => {
  for (const s of ['denied', 'blocked', 'ask-matched', 'allow-listed', 'sandbox-executed']) assert.equal(parseWorkBuddyAuditLine(event(s)), null)
  assert.equal(parseWorkBuddyAuditLine(event('created', 1, 'needs-approval')), null)
  assert.equal(parseWorkBuddyAuditLine(event('approved', 1, 'allowed')), null)
  assert.equal(parseWorkBuddyAuditLine(event('needs-approval', 1, 'info', 'vendor-other')), null)
  const wait = parseWorkBuddyAuditLine(event('needs-approval'))
  const clear = parseWorkBuddyAuditLine(event('approved', 1, 'approved'))
  assert.equal(wait.state, 'needs-approval')
  assert.equal(clear.kind, 'wait-cleared')
  assert.equal(clear.state, 'unknown')
  assert.equal(wait.requestId, clear.requestId)
  assert.equal(wait.root, undefined)
  assert.doesNotMatch(JSON.stringify([wait, clear]), /fixture-request|fixture-session|SECRET_SAMPLE|\/outside\//)
})

test('real Core: historical and live safety decisions without root evidence cannot enter task feed or notify', async (t) => {
  const { path, trace, notices, runtime } = await setup(t)
  await writeFile(path, event('needs-approval') + event('approved', 1, 'approved'))
  const rows = await runtime.start()
  assert.deepEqual(trace, [])
  assert.deepEqual(rows.find(r => r.src === 'workbuddy').plan.writes, [])
  const connected = (await runtime.connect([select(rows, 'workbuddy')])).find(r => r.src === 'workbuddy')
  assert.equal(connected.state, 'connected')
  assert.deepEqual(connected.actions, [])
  await until(() => trace.length === 2)
  assert.ok(trace.every(([, m]) => m.replay))
  const live = event('needs-approval', 2)
  await appendFile(path, live.slice(0, -2))
  await delay(30)
  assert.equal(trace.length, 2)
  await appendFile(path, live.slice(-2) + event('approved', 3, 'approved'))
  await until(() => trace.length === 4)
  assert.ok(trace.slice(2).every(([, m]) => !m.replay))
  assert.deepEqual(runtime.feed().items, [])
  assert.equal(runtime.feed().counts.running, 0)
  assert.deepEqual(notices, [])
  await assert.rejects(runtime.invoke('workbuddy', 'approve', 'fixture-session'), { code: 'ACTION_UNAVAILABLE' })
  assert.equal((await runtime.revoke('workbuddy')).authorized, false)
  await appendFile(path, event('needs-approval', 4))
  await delay(30)
  assert.equal(trace.length, 4)
})

test('rejects a day-log symlink without ingesting data', async (t) => {
  const { dir, path, trace, runtime } = await setup(t)
  const foreign = join(dir, 'not-a-daily-audit.jsonl')
  await writeFile(foreign, event('needs-approval'))
  await symlink(foreign, path)
  const rows = await runtime.start()
  const connected = (await runtime.connect([select(rows, 'workbuddy')])).find(r => r.src === 'workbuddy')
  assert.equal(connected.state, 'permission-denied')
  assert.deepEqual(trace, [])
})
