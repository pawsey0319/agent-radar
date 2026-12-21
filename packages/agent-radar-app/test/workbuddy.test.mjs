import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFile, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { createStandaloneProjection } from '../../radar-core/src/standalone-projection.js'
import { createRuntime, memoryConsentStore } from '../src/runtime.js'
import { createWorkBuddyAdapter, parseWorkBuddyAuditLine } from '../src/providers/workbuddy.js'
import { select } from './fixtures/providers.mjs'

const base = new Date(2026, 11, 11, 11).getTime()
const event = (suffix, t = 0, decision = 'info', category = 'file-safety', override = {}) => JSON.stringify({
  category, eventType: `${category}.${suffix}`, decision, timestamp: base + t, sessionId: 'fixture-session', toolCallId: 'fixture-request',
  commandPreview: 'SECRET_SAMPLE', messageParams: { paths: ['/outside/secret'] }, ...override,
}) + '\n'
async function until(fn) {
  for (let i = 0; i < 100; i++) { if (fn()) return; await delay(10) }
  assert.fail('timed out waiting for audit observer')
}

async function waitFor(fn, description, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fn()) return
    await delay(10)
  }
  assert.fail(`timed out waiting for ${description}`)
}

async function setup(t, previous = false, clock = () => base, runningProbe = () => true) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'workbuddy-test-')))
  const path = join(dir, '2026-12-11.jsonl')
  const core = createStandaloneProjection({ now: clock })
  const trace = [], notices = []
  const projection = { ...core, ingest(event, meta) { trace.push([event, meta]); return core.ingest(event, meta) } }
  const adapter = createWorkBuddyAdapter({ auditDirectory: dir, database: join(dir, 'workbuddy.db'), now: () => new Date(clock()),
    installedProbe: () => ({ installed: true, version: 'fixture' }), runningProbe, pollMs: 5 })
  const store = memoryConsentStore()
  if (previous) store.save('workbuddy', { status: 'active', contribs: [], scope: {
    version: 'fixture', reads: [dir], writes: [], dialogs: [], risks: [
      '只读当日安全审计；没有根会话和任务结果的证据，不生成任务或提醒。审批只能在 WorkBuddy 内处理；命令和路径预览不会转发，也不会访问账号或会话存储。',
    ],
  } })
  const runtime = createRuntime({ adapters: [adapter], projection, store, now: () => base, onNotifications: (batch) => notices.push(...batch) })
  t.after(async () => { await runtime.stop(); await rm(dir, { recursive: true, force: true }) })
  return { dir, path, trace, notices, runtime }
}

test('WorkBuddy activity requires opt-in, fresh roots and a live client; approvals survive replacement', async t => {
  let time = base, running = true, probes = 0
  const { dir, path, runtime, notices } = await setup(t, false, () => time, () => { probes++; return running })
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(join(dir, 'workbuddy.db'))
  t.after(() => db.close())
  db.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY,title,custom_title,status,last_activity_at,deleted_at,is_playground,is_background_automation,source_mode,visibility,conversation_origin,parent_session_id)')
  const add = db.prepare("INSERT INTO sessions(id,title,custom_title,status,last_activity_at,deleted_at,is_playground,is_background_automation,source_mode,visibility,conversation_origin) VALUES(?, 'name', '同名', 'active', ?, NULL,0,?,'craft',NULL,NULL)")
  add.run('old', base - 999999, 0)
  const rows = await runtime.start()
  await runtime.connect([select(rows, 'workbuddy')])
  const beforeGrant = probes
  assert.ok(beforeGrant > 0, 'discovery checked the installed client')
  await delay(30)
  assert.equal(probes, beforeGrant, 'approval-only consent does not start activity polling')
  const plan = runtime.titlePreview('workbuddy')
  await runtime.connect([{ src: 'workbuddy', allow: true, planId: plan.planId }])
  await until(() => probes >= beforeGrant + 2)
  assert.equal(runtime.feed().counts.running, 0)
  time += 50
  add.run('root1', time, 0); add.run('root2', time, 0); add.run('bot', time, 1)
  await until(() => runtime.feed().counts.running === 2)
  assert.deepEqual(runtime.feed().items.map(row => row.title), ['同名', '同名'])
  await writeFile(path, event('needs-approval', 50))
  await until(() => runtime.feed().counts.approvals === 1)
  db.exec("UPDATE sessions SET status='completed' WHERE id='root1'")
  await until(() => runtime.feed().counts.running === 1)
  assert.equal(runtime.feed().counts.approvals, 1)
  time += 90001
  await until(() => runtime.feed().counts.running === 0)
  add.run('new', time, 0)
  await until(() => runtime.feed().counts.running === 1)
  running = false
  await until(() => runtime.feed().counts.running === 0)
  assert.equal(notices.length, 1)
  await runtime.revoke('workbuddy')
  assert.deepEqual(runtime.feed().items, [])
})

test('authorized WorkBuddy first poll sees a post-grant task and publishes one exact completion', async t => {
  let time = base
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'workbuddy-lifecycle-')))
  const path = join(dir, '2026-12-11.jsonl'), database = join(dir, 'workbuddy.db')
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(database)
  db.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY,title,custom_title,status,last_activity_at,deleted_at,is_playground,is_background_automation,source_mode,visibility,conversation_origin,parent_session_id)')
  const put = db.prepare('INSERT INTO sessions(id,title,custom_title,status,last_activity_at,deleted_at,is_playground,is_background_automation,source_mode,visibility,conversation_origin) VALUES(?, ?, ?, ?, ?, NULL, 0, 0, \'craft\', NULL, NULL)')
  put.run('history', '历史', '历史完成', 'completed', base - 1)
  const core = createStandaloneProjection({ now: () => time })
  const snapshots = [], notices = [], feeds = []
  const projection = { ...core, replaceWorkBuddyRoots(events, meta) {
    snapshots.push({ events: structuredClone(events), ...meta })
    return core.replaceWorkBuddyRoots(events, meta)
  } }
  const adapter = createWorkBuddyAdapter({ auditDirectory: dir, database, now: () => new Date(time), pollMs: 100,
    installedProbe: () => ({ installed: true, version: 'fixture' }),
    runningProbe: () => true })
  const runtime = createRuntime({ adapters: [adapter], projection, now: () => time,
    onNotifications: batch => notices.push(...batch), onFeed: view => feeds.push(view) })
  t.after(async () => { await runtime.stop(); db.close(); await rm(dir, { recursive: true, force: true }) })
  const rows = await runtime.start()
  const linked = await runtime.connect([select(rows, 'workbuddy')])
  assert.equal(linked.find(row => row.src === 'workbuddy')?.state, 'connected', JSON.stringify(linked.find(row => row.src === 'workbuddy')))
  const titlePlan = runtime.titlePreview('workbuddy')
  await runtime.connect([{ src: 'workbuddy', allow: true, planId: titlePlan.planId }])
  time += 10
  put.run('root', '真实长任务', '获授权标题', 'active', time)
  db.prepare("INSERT INTO sessions(id,title,custom_title,status,last_activity_at,parent_session_id,source_mode) VALUES('child','子会话','子标题','active',?, 'root','craft')").run(time)
  time += 10
  await until(() => runtime.feed().counts.running === 1)
  assert.equal(runtime.feed().items.filter(row => row.src === 'workbuddy').length, 1, 'an explicitly parented sub-session is not an independent running root')
  const initial = runtime.feed().items.find(row => row.src === 'workbuddy')
  assert.equal(initial.title, '获授权标题')
  assert.equal(notices.length, 0, 'a start observed after consent does not notify')

  time += 100
  db.prepare("UPDATE sessions SET status='completed', last_activity_at=? WHERE id='root'").run(time)
  await until(() => runtime.feed().counts.running === 0 && runtime.feed().counts.doneUnread === 1)
  assert.equal(runtime.feed().items.find(row => row.src === 'workbuddy').status, 'done')
  assert.equal(notices.length, 1)
  assert.equal(notices[0].title, '获授权标题')
  assert.equal(notices[0].completion.finishedAt, time)
  assert.equal(notices[0].completion.turnKey, runtime.feed().items[0].turnKey)
  await delay(40)
  assert.equal(notices.length, 1, 'repeated same terminal snapshot cannot notify twice')

  const firstDone = runtime.feed().items.find(row => row.src === 'workbuddy')
  const oldSnapshot = snapshots.at(-1)
  time += 100
  db.prepare("UPDATE sessions SET status='active', last_activity_at=? WHERE id='root'").run(time)
  await until(() => runtime.feed().counts.running === 1)
  const nextTurn = runtime.feed().items.find(row => row.src === 'workbuddy')
  assert.notEqual(nextTurn.turnKey, firstDone.turnKey, 'same session gets an independent next-turn identity')
  assert.equal(core.replaceWorkBuddyRoots(oldSnapshot.events, { observedAt: oldSnapshot.observedAt }), false,
    'a late older full snapshot is rejected, not allowed to replace a newer turn')
  assert.equal(runtime.feed().counts.running, 1)

  time += 20
  put.run('failed', '失败任务', '失败任务', 'active', time)
  await until(() => runtime.feed().counts.running === 2)
  time += 20
  db.prepare("UPDATE sessions SET status='failed', last_activity_at=? WHERE id='failed'").run(time)
  await until(() => runtime.feed().counts.running === 1 && runtime.feed().counts.failed === 1)
  assert.equal(notices.at(-1).body, 'Session failed')

  time += 20
  put.run('canceled', '取消任务', '取消任务', 'active', time)
  await until(() => runtime.feed().counts.running === 2)
  time += 20
  db.prepare("UPDATE sessions SET status='canceled', last_activity_at=? WHERE id='canceled'").run(time)
  await until(() => runtime.feed().counts.running === 1 && runtime.feed().counts.failed === 1)
  assert.equal(notices.at(-1).body, 'Session canceled')

  time += 20
  put.run('vanished', '消失任务', '消失任务', 'active', time)
  await until(() => runtime.feed().counts.running === 2)
  db.prepare("DELETE FROM sessions WHERE id='vanished'").run()
  await until(() => runtime.feed().counts.running === 1)
  assert.equal(notices.length, 3, 'disappearance withdraws a root without fabricating a terminal notice')

  time += 20
  put.run('uncertain', '读取异常任务', '读取异常任务', 'active', time)
  await until(() => runtime.feed().counts.running === 2)
  const parked = join(dir, 'workbuddy.db.parked')
  await rename(database, parked)
  await until(() => runtime.feed().counts.running === 0 &&
    runtime.feed().items.some(row => row.ref === createHash('sha256').update('uncertain').digest('hex') && row.status === 'unknown'))
  await rename(parked, database)
  await delay(120)
  assert.equal(runtime.feed().counts.running, 0, 'a recovered read does not revive an unknown same-epoch active row')
  time += 20
  db.prepare("UPDATE sessions SET status='completed', last_activity_at=? WHERE id='uncertain'").run(time)
  await until(() => runtime.feed().counts.running === 0 && runtime.feed().counts.doneUnread === 1)
  assert.equal(notices.length, 4, 'a later explicit completion resolves unknown without fabricating earlier success')
  await runtime.revoke('workbuddy')
  assert.deepEqual(runtime.feed().items, [])
  const fresh = await runtime.discover()
  const relinked = await runtime.connect([select(fresh, 'workbuddy')])
  assert.equal(relinked.find(row => row.src === 'workbuddy')?.state, 'connected', JSON.stringify(relinked.find(row => row.src === 'workbuddy')))
  const regrant = runtime.titlePreview('workbuddy')
  await runtime.connect([{ src: 'workbuddy', allow: true, planId: regrant.planId }])
  await delay(120)
  assert.equal(runtime.feed().counts.running, 0, 'reconnect does not restore old active rows or history')
  assert.equal(notices.length, 4, 'reconnect never replays pre-grant completions')
})

test('same WorkBuddy root delivers once per stable turn with exact completion targets', async t => {
  for (const readA of [false, true]) await t.test(readA ? 'prior A already read' : 'prior A remains unread', async t => {
    let time = base
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'workbuddy-repeat-turn-')))
    const database = join(dir, 'workbuddy.db')
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(database)
    db.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY,title,custom_title,status,last_activity_at,deleted_at,is_playground,is_background_automation,source_mode,visibility,conversation_origin,parent_session_id)')
    const put = db.prepare("INSERT OR REPLACE INTO sessions(id,title,custom_title,status,last_activity_at,deleted_at,is_playground,is_background_automation,source_mode,visibility,conversation_origin) VALUES(?, 'same', ?, ?, ?, NULL,0,0,'craft',NULL,NULL)")
    const core = createStandaloneProjection({ now: () => time })
    const snapshots = [], notices = []
    const projection = { ...core, replaceWorkBuddyRoots(events, meta) {
      snapshots.push({ events: structuredClone(events), ...meta })
      return core.replaceWorkBuddyRoots(events, meta)
    } }
    const adapter = createWorkBuddyAdapter({ auditDirectory: dir, database, now: () => new Date(time), pollMs: 5,
      installedProbe: () => ({ installed: true, version: 'fixture' }), runningProbe: () => true })
    const runtime = createRuntime({ adapters: [adapter], projection, now: () => time,
      onNotifications: batch => notices.push(...batch) })
    t.after(async () => { await runtime.stop(); db.close(); await rm(dir, { recursive: true, force: true }) })
    const rows = await runtime.start()
    await runtime.connect([select(rows, 'workbuddy')])
    const titlePlan = runtime.titlePreview('workbuddy')
    await runtime.connect([{ src: 'workbuddy', allow: true, planId: titlePlan.planId }])

    const rootHash = createHash('sha256').update('same-root').digest('hex')
    time += 20
    put.run('same-root', 'A', 'active', time)
    await until(() => runtime.feed().counts.running === 1)
    const aStart = snapshots.at(-1).events.find(row => row.sessionId === rootHash)
    time += 10
    put.run('same-root', 'A', 'completed', time)
    await until(() => runtime.feed().counts.running === 0 && runtime.feed().counts.doneUnread === 1 && notices.length === 1)
    const a = runtime.feed().items.find(row => row.ref === rootHash)
    const noticeA = structuredClone(notices[0])
    assert.equal(a.status, 'done')
    assert.equal(noticeA.target.id, `workbuddy:${rootHash}`)
    assert.equal(noticeA.target.updatedAt, a.finishedAt)
    assert.equal(noticeA.target.turnKey, a.turnKey)
    assert.equal(noticeA.completion.id, noticeA.target.id)
    assert.equal(noticeA.completion.turnKey, a.turnKey)
    assert.equal(noticeA.completion.finishedAt, a.finishedAt)
    await delay(35)
    assert.equal(notices.length, 1, 'repeated snapshots of A cannot duplicate its notice')

    if (readA) {
      const finishA = snapshots.at(-1).events.find(row => row.sessionId === rootHash)
      time += 1
      assert.equal(core.observeSelection({ src: 'workbuddy', sessionId: rootHash, finishedAt: a.finishedAt,
        observedAt: time, foreground: true, selected: true, loaded: true, epochId: finishA.epochId }), true)
      assert.equal(runtime.feed().counts.doneUnread, 0)
    }

    time += 20
    put.run('same-root', 'B', 'active', time)
    await until(() => runtime.feed().counts.running === 1)
    const bStartSnapshot = snapshots.at(-1)
    const bStart = bStartSnapshot.events.find(row => row.sessionId === rootHash)
    const bStarted = runtime.feed().items.find(row => row.ref === rootHash)
    assert.notEqual(bStarted.turnKey, a.turnKey)
    const aTerminal = snapshots.findLast(snapshot => snapshot.events.some(row => row.sessionId === rootHash && row.state === 'done'))
      .events.find(row => row.sessionId === rootHash && row.state === 'done')
    time += 10
    put.run('same-root', 'B', 'completed', time)
    for (let i = 0; i < 100 && !(runtime.feed().counts.running === 0 && runtime.feed().counts.doneUnread === 1 && notices.length === 2); i++) await delay(10)
    assert.deepEqual([runtime.feed().counts.running, runtime.feed().counts.doneUnread, notices.length], [0, 1, 2],
      JSON.stringify({ items: runtime.feed().items, notices: notices.map(item => ({ target: item.target, completion: item.completion })), snapshots: snapshots.slice(-3) }))
    const b = runtime.feed().items.find(row => row.ref === rootHash)
    const noticeB = structuredClone(notices[1])
    assert.equal(b.status, 'done')
    assert.notEqual(noticeB.id, noticeA.id)
    assert.equal(noticeB.target.id, `workbuddy:${rootHash}`)
    assert.equal(noticeB.target.id, noticeA.target.id, 'same root keeps its stable target identity')
    assert.equal(noticeB.target.updatedAt, b.finishedAt)
    assert.equal(noticeB.target.turnKey, b.turnKey)
    assert.notEqual(noticeB.target.turnKey, noticeA.target.turnKey)
    assert.equal(noticeB.completion.id, noticeB.target.id)
    assert.equal(noticeB.completion.turnKey, b.turnKey)
    assert.equal(noticeB.completion.finishedAt, b.finishedAt)

    time += 1
    assert.equal(core.replaceWorkBuddyRoots([aTerminal], { observedAt: time }), true,
      'a late A completion is an accepted observation timestamp but cannot replace B identity')
    assert.equal(runtime.feed().items.find(row => row.ref === rootHash).turnKey, b.turnKey)
    if (readA) assert.equal(core.observeSelection({ src: 'workbuddy', sessionId: rootHash, finishedAt: a.finishedAt,
      observedAt: time, foreground: true, selected: true, loaded: true, epochId: aStart.epochId }), false,
      'a late A read receipt cannot clear B')
    assert.equal(runtime.feed().counts.doneUnread, 1, 'late A state/receipt cannot clear current B')

    time += 10
    put.run('same-root', 'B renamed after finish', 'completed', time)
    await until(() => runtime.feed().items.find(row => row.ref === rootHash)?.title === 'B renamed after finish')
    assert.equal(notices.length, 2, 'same-turn metadata/time change cannot issue another notice')
    assert.equal(runtime.feed().counts.doneUnread, 1, JSON.stringify({ item: runtime.feed().items.find(row => row.ref === rootHash), aTurn: a.turnKey,
      bTurn: b.turnKey, aFinishedAt: a.finishedAt, bFinishedAt: b.finishedAt }))
    assert.ok(bStart.epochId)
  })
})

test('older WorkBuddy database writebacks preserve a newer root without renewing its timestamp', async t => {
  for (const readA of [false, true]) await t.test(readA ? 'A was read' : 'A remains unread', async t => {
    let time = base, activityPolls = 0
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'workbuddy-delayed-db-')))
    const database = join(dir, 'workbuddy.db')
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(database)
    db.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY,title,custom_title,status,last_activity_at,deleted_at,is_playground,is_background_automation,source_mode,visibility,conversation_origin,parent_session_id)')
    const put = db.prepare("INSERT OR REPLACE INTO sessions(id,title,custom_title,status,last_activity_at,deleted_at,is_playground,is_background_automation,source_mode,visibility,conversation_origin,parent_session_id) VALUES(?,?,?,?,?,NULL,0,0,'craft',NULL,NULL,NULL)")
    const update = db.prepare('UPDATE sessions SET status=?, last_activity_at=? WHERE id=?')
    const core = createStandaloneProjection({ now: () => time })
    const snapshots = [], notices = []
    const projection = { ...core, replaceWorkBuddyRoots(events, meta) {
      snapshots.push({ events: structuredClone(events), ...meta })
      return core.replaceWorkBuddyRoots(events, meta)
    } }
    const adapter = createWorkBuddyAdapter({ auditDirectory: dir, database, now: () => new Date(time), pollMs: 1_000,
      installedProbe: () => ({ installed: true, version: 'fixture' }), runningProbe: () => { activityPolls++; return true } })
    const runtime = createRuntime({ adapters: [adapter], projection, now: () => time,
      onNotifications: batch => notices.push(...batch) })
    t.after(async () => { await runtime.stop(); db.close(); await rm(dir, { recursive: true, force: true }) })
    const running = () => runtime.feed().items.filter(row => row.src === 'workbuddy' && row.status === 'running')
    const row = name => runtime.feed().items.find(item => item.ref === createHash('sha256').update(name).digest('hex'))
    const notificationFor = (id, turnKey) => notices.filter(item => item.target.id === `workbuddy:${id}` && item.target.turnKey === turnKey)
    const waitNextPolls = async (count, label) => {
      const before = activityPolls
      await waitFor(() => activityPolls >= before + count, `${count} WorkBuddy DB polls (${label})`, 5_000)
    }

    const discovered = await runtime.start()
    await runtime.connect([select(discovered, 'workbuddy')])
    const titlePlan = runtime.titlePreview('workbuddy')
    await runtime.connect([{ src: 'workbuddy', allow: true, planId: titlePlan.planId }])
    const rootId = createHash('sha256').update('same-root').digest('hex')
    const otherId = createHash('sha256').update('other-root').digest('hex')

    time += 10
    const aStartedAt = time
    put.run('same-root', 'same-root', 'A', 'active', aStartedAt)
    await waitFor(() => running().length === 1, 'A active in database polling', 5_000)
    const aStart = snapshots.at(-1).events.find(entry => entry.sessionId === rootId)
    time += 10
    const aFinishedAt = time
    update.run('completed', aFinishedAt, 'same-root')
    await waitFor(() => row('same-root')?.status === 'done' && notices.length === 1,
      'A terminal projection and notice', 5_000)
    const a = row('same-root')
    assert.equal(a.finishedAt, aFinishedAt)
    if (readA) {
      time += 1
      assert.equal(core.observeSelection({ src: 'workbuddy', sessionId: rootId, finishedAt: a.finishedAt,
        observedAt: time, foreground: true, selected: true, loaded: true, epochId: aStart.epochId }), true)
      assert.equal(runtime.feed().counts.doneUnread, 0)
    } else assert.equal(runtime.feed().counts.doneUnread, 1)

    time = aFinishedAt + 95_639
    const bStartedAt = time
    put.run('same-root', 'same-root', 'B', 'active', bStartedAt)
    await waitFor(() => running().length === 1 && row('same-root')?.turnKey !== a.turnKey,
      'B as a new active epoch', 5_000)
    const bStart = row('same-root')
    assert.notEqual(bStart.turnKey, a.turnKey)

    // Rewind the same database row to A's active timestamp while B is running.
    const beforeRunningRewind = activityPolls
    update.run('active', aStartedAt, 'same-root')
    await waitFor(() => activityPolls >= beforeRunningRewind + 2, 'two polls of stale A while B runs', 5_000)
    const bAfterRunningRewind = row('same-root')
    assert.equal(running().length, 1)
    assert.equal(bAfterRunningRewind.status, 'running')
    assert.equal(bAfterRunningRewind.turnKey, bStart.turnKey)
    assert.equal(bAfterRunningRewind.updatedAt, bStart.updatedAt, 'old polls must not refresh B original time')
    assert.equal(notices.length, 1, 'stale active A must not generate or clear a task notice')

    // A different root remains independently observable and may complete normally.
    time += 10
    const otherStartedAt = time
    put.run('other-root', 'other-root', 'other', 'active', otherStartedAt)
    await waitFor(() => running().length === 2, 'an unrelated root beside stale B', 5_000)
    time += 10
    const otherFinishedAt = time
    update.run('completed', otherFinishedAt, 'other-root')
    await waitFor(() => running().length === 1 && row('other-root')?.status === 'done',
      'unrelated root completion', 5_000)
    assert.equal(notificationFor(otherId, row('other-root').turnKey).length, 1)

    // Restore B as active; it keeps its original epoch, then completes once.
    update.run('active', bStartedAt, 'same-root')
    await waitNextPolls(1, 'restore B while running')
    assert.equal(row('same-root').turnKey, bStart.turnKey)
    assert.equal(running().length, 1)
    time += 10
    const bFinishedAt = time
    update.run('completed', bFinishedAt, 'same-root')
    await waitFor(() => row('same-root')?.status === 'done' && runtime.feed().counts.doneUnread === 2 &&
      notificationFor(rootId, bStart.turnKey).length === 1, 'B completion and reminder', 5_000)
    const bDone = row('same-root')
    assert.equal(bDone.finishedAt, bFinishedAt)

    // A tracked row that still exists but changes an eligibility field is not
    // confused with an out-of-window row; physical deletion also withdraws.
    time += 5
    put.run('qualification-change', 'qualification-change', 'Q', 'active', time)
    await waitFor(() => running().length === 1, 'a separately tracked root before qualification change', 5_000)
    db.prepare("UPDATE sessions SET source_mode='other' WHERE id='qualification-change'").run()
    await waitFor(() => !row('qualification-change') && running().length === 0,
      'qualification loss withdraws only that root', 5_000)
    time += 5
    put.run('deleted-root', 'deleted-root', 'D', 'active', time)
    await waitFor(() => running().length === 1, 'a separately tracked root before deletion', 5_000)
    db.prepare("DELETE FROM sessions WHERE id='deleted-root'").run()
    await waitFor(() => !row('deleted-root') && running().length === 0,
      'true deletion withdraws only that root', 5_000)

    // R8 case: after B's card is visible, the same DB row is written back to A.
    time += 1
    update.run('completed', aFinishedAt, 'same-root')
    const beforeDoneRewind = activityPolls
    await waitFor(() => activityPolls >= beforeDoneRewind + 2, 'two polls of stale A after B completes', 5_000)
    const bAfterDoneRewind = row('same-root')
    assert.equal(bAfterDoneRewind.status, 'done')
    assert.equal(bAfterDoneRewind.turnKey, bDone.turnKey)
    assert.equal(bAfterDoneRewind.finishedAt, bFinishedAt, 'stale A cannot refresh B completion time')
    assert.equal(runtime.feed().counts.doneUnread, 2, 'the B and unrelated completion remain unread')
    assert.equal(notificationFor(rootId, bStart.turnKey).length, 1,
      'repeated stale-A polls cannot duplicate B notice')
    assert.equal(notices.length, 3, 'A, the unrelated root and B each delivered exactly once')

    // Restoring B must not duplicate it; a later C epoch remains independent.
    update.run('completed', bFinishedAt, 'same-root')
    await waitNextPolls(1, 'restore B terminal row')
    assert.equal(row('same-root').finishedAt, bFinishedAt)
    assert.equal(notificationFor(rootId, bStart.turnKey).length, 1)

    // A tracked row exists, but the database's bounded discovery window is
    // strict: one millisecond inside stays visible; equality and outside expire.
    time = bFinishedAt + 89_999
    await waitNextPolls(1, 'one millisecond inside B original activity window')
    assert.equal(row('same-root')?.turnKey, bDone.turnKey)
    time = bFinishedAt + 90_000
    await waitFor(() => !row('same-root') && runtime.feed().counts.doneUnread === 0,
      'exact B activity-window boundary', 5_000)
    time = bFinishedAt + 90_001
    await waitNextPolls(1, 'one millisecond outside B original activity window')
    assert.equal(row('same-root'), undefined)
    assert.equal(notices.length, 3, 'expiry is withdrawal, not a fabricated completion')
    time += 10
    const cStartedAt = time
    put.run('same-root', 'same-root', 'C', 'active', cStartedAt)
    await waitFor(() => running().length === 1 && row('same-root')?.status === 'running', 'new C turn', 5_000)
    const cStart = row('same-root')
    assert.notEqual(cStart.turnKey, bStart.turnKey)
    time += 10
    const cFinishedAt = time
    update.run('completed', cFinishedAt, 'same-root')
    await waitFor(() => row('same-root')?.status === 'done' &&
      notificationFor(rootId, cStart.turnKey).length === 1, 'C terminal notice', 5_000)
    assert.equal(row('same-root').finishedAt, cFinishedAt)
  })
})

test('only explicitly observed approval requests and matching outcome-shaped records are eligible; no terminal inference', () => {
  for (const s of ['denied', 'blocked', 'ask-matched', 'allow-listed', 'sandbox-executed']) assert.equal(parseWorkBuddyAuditLine(event(s)), null)
  assert.equal(parseWorkBuddyAuditLine(event('created', 1, 'needs-approval')), null)
  assert.equal(parseWorkBuddyAuditLine(event('approved', 1, 'allowed')), null)
  assert.equal(parseWorkBuddyAuditLine(event('needs-approval', 1, 'info', 'vendor-other')), null)
  for (const override of [{ category: 'command-safety' }, { decision: 'approved' }, { decision: 'denied' },
    { decision: ['info'] }, { eventType: {} }, { sessionId: '' }, { toolCallId: null }]) {
    assert.equal(parseWorkBuddyAuditLine(event('needs-approval', 1, 'info', 'file-safety', override)), null)
  }
  const wait = parseWorkBuddyAuditLine(event('needs-approval'))
  const clear = parseWorkBuddyAuditLine(event('approved', 1, 'approved'))
  assert.equal(wait.state, 'needs-approval')
  assert.equal(clear.kind, 'wait-cleared')
  assert.equal(clear.state, 'unknown')
  assert.equal(wait.requestId, clear.requestId)
  const denied = parseWorkBuddyAuditLine(event('denied', 1, 'denied'))
  assert.deepEqual(denied, clear)
  assert.equal(wait.root, undefined)
  assert.doesNotMatch(JSON.stringify([wait, clear]), /fixture-request|fixture-session|SECRET_SAMPLE|\/outside\//)
})

test('historical safety decisions and the same request replayed live never alert or create a task', async (t) => {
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
  await assert.rejects(runtime.invoke('workbuddy', 'approve', 'fixture-session',
    {id:'fixture-session',instanceId:null,turnKey:null}), { code: 'ACTION_UNAVAILABLE' })
  assert.equal((await runtime.revoke('workbuddy')).authorized, false)
  await appendFile(path, event('needs-approval', 4))
  await delay(30)
  assert.equal(trace.length, 4)
})

test('existing silent-only grant requires preview and consent before live approval notices', async (t) => {
  const { path, dir, trace, notices, runtime } = await setup(t, true)
  const rows = await runtime.start(), wb = rows.find(row => row.src === 'workbuddy')
  assert.equal(wb.reason, 'NOT_AUTHORIZED')
  assert.deepEqual(wb.plan.reads, [dir]); assert.deepEqual(wb.plan.writes, [])
  assert.match(wb.plan.risks[0], /待批/u)
  assert.match(wb.plan.risks[0], /提醒/u)
  await runtime.connect([select(rows, 'workbuddy', false)])
  await writeFile(path, event('needs-approval', 1))
  await delay(50)
  assert.deepEqual(trace, [])
  assert.equal((await runtime.connect([select(rows, 'workbuddy')])).find(row => row.src === 'workbuddy').state, 'connected')
  await until(() => trace.length === 1)
  assert.equal(trace[0][1].replay, true)
  assert.deepEqual(notices, [])
  await appendFile(path, event('needs-approval', 2, 'info', 'command-safety', { toolCallId: 'live-request' }))
  await until(() => notices.length === 1)
  assert.equal(runtime.feed().counts.approvals, 1)
})

test('two sessions sharing one request ID alert separately, clear by exact pair and never count as roots', async (t) => {
  const { path, trace, notices, runtime } = await setup(t)
  const rows = await runtime.start()
  await runtime.connect([select(rows, 'workbuddy')])
  const second = { sessionId: 'second-session' }
  const live = event('needs-approval', 1)
  await writeFile(path, live + live + event('needs-approval', 2, 'info', 'file-safety', second))
  await until(() => trace.length === 3)
  const feed = runtime.feed()
  assert.equal(feed.counts.approvals, 2); assert.equal(feed.counts.pending, 2)
  assert.equal(feed.counts.running, 0); assert.equal(feed.counts.doneUnread, 0)
  assert.equal(notices.length, 2)
  assert.equal(new Set(notices.map(n => n.target.id)).size, 2)
  assert.ok(feed.items.every(row => row.kind === 'approval' && row.status === 'needs-approval' && !row.actions.length))
  assert.ok(notices.every(n => n.src === 'workbuddy' && !n.completion && feed.items.some(row => row.id === n.target.id)))
  assert.doesNotMatch(JSON.stringify([feed, notices, trace]), /fixture-request|fixture-session|second-session|SECRET_SAMPLE|\/outside\//u)
  await appendFile(path, event('approved', 3, 'approved', 'file-safety', { toolCallId: 'wrong' }) + event('denied', 4, 'denied'))
  await until(() => runtime.feed().items.length === 1)
  assert.equal(runtime.feed().items[0].id, notices[1].target.id)
  await appendFile(path, event('approved', 5, 'approved', 'file-safety', second) + live)
  await until(() => runtime.feed().items.length === 0)
  assert.equal(notices.length, 2)
  await appendFile(path, event('needs-approval', 6, 'info', 'command-safety', { toolCallId: 'new-request' }))
  await until(() => runtime.feed().items.length === 1)
  assert.equal(notices.length, 3)
  await runtime.revoke('workbuddy')
  assert.equal(runtime.feed().items.length, 0)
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

test('rotated audit keeps history silent without swallowing a new prompt in the replacement file', async (t) => {
  const { dir, path, trace, notices, runtime } = await setup(t)
  const history = event('needs-approval', -1000)
  await writeFile(path, history)
  await runtime.connect([select(await runtime.start(), 'workbuddy')])
  await until(() => trace.length === 1)
  const replacement = join(dir, 'replacement')
  await writeFile(replacement, history + event('needs-approval', -500, 'info', 'file-safety', { toolCallId: 'backlog' }) +
    event('needs-approval', 10, 'info', 'file-safety', { toolCallId: 'fresh' }))
  await rename(replacement, path)
  await until(() => trace.length === 4)
  assert.deepEqual(trace.map(([, m]) => m.replay), [true, true, true, false])
  assert.equal(notices.length, 1)
  assert.equal(runtime.feed().items.length, 1)
  await appendFile(path, event('approved', 20, 'approved', 'file-safety', { toolCallId: 'fresh' }))
  await until(() => runtime.feed().items.length === 0)
  assert.equal(notices.length, 1)
})


test('atomic replacement between open and stat keeps the observer live and a new approval visible once', async t => {
  const { default: files } = await import('node:fs/promises')
  const { syncBuiltinESMExports } = await import('node:module')
  const { dir, path, trace, notices, runtime } = await setup(t)
  const old = event('needs-approval', -1000)
  await writeFile(path, old)
  const source = () => runtime.diagnostics().find(r => r.src === 'workbuddy')
  await runtime.connect([select(await runtime.start(), 'workbuddy')])
  await until(() => trace.length === 1)
  const replacement = join(dir, 'next-audit')
  await writeFile(replacement, old + event('needs-approval', 10, 'info', 'file-safety', {toolCallId:'next'}))
  let rotated = false, unlinked = false
  const originalOpen = files.open
  const patched = t.mock.method(files, 'open', async function (...args) {
    const fd = await originalOpen(...args)
    if (!rotated && args[0] === path) {
      rotated = true
      await rename(replacement, path)
      unlinked = (await fd.stat()).nlink === 0
    }
    return fd
  })
  syncBuiltinESMExports()
  try {
    await until(() => rotated && (source().state !== 'connected' || notices.length > 0))
    assert.equal(unlinked, true)
    assert.equal(source().state, 'connected', 'reader disconnected during rotation')
    assert.deepEqual(trace.map(([,meta]) => meta.replay), [true,true,false])
    assert.equal(runtime.feed().counts.approvals, 1)
    await appendFile(path, event('approved', 20, 'approved', 'file-safety', {toolCallId:'next'}))
    await until(() => runtime.feed().counts.approvals === 0)
    assert.equal(notices.length, 1)
  } finally { patched.mock.restore(); syncBuiltinESMExports() }
})

test('WorkBuddy capacity overflow stays partial, recovers at 256, expires, and accepts new roots', async t => {
  let time = base, activityPolls = 0
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'workbuddy-capacity-recovery-')))
  const database = join(dir, 'workbuddy.db')
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(database)
  db.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY,title,custom_title,status,last_activity_at,deleted_at,is_playground,is_background_automation,source_mode,visibility,conversation_origin,parent_session_id)')
  const put = db.prepare("INSERT OR REPLACE INTO sessions(id,title,custom_title,status,last_activity_at,deleted_at,is_playground,is_background_automation,source_mode,visibility,conversation_origin,parent_session_id) VALUES(?,?,?,'active',?,NULL,0,0,'craft',NULL,NULL,NULL)")
  const updateAll = db.prepare('UPDATE sessions SET last_activity_at=? WHERE deleted_at IS NULL')
  const update = db.prepare('UPDATE sessions SET status=?,last_activity_at=? WHERE id=?')
  const core = createStandaloneProjection({ now: () => time })
  const snapshots = [], notices = []
  const projection = { ...core, replaceWorkBuddyRoots(events, meta) {
    snapshots.push({ events: structuredClone(events), ...meta })
    return core.replaceWorkBuddyRoots(events, meta)
  } }
  const adapter = createWorkBuddyAdapter({ auditDirectory: dir, database, now: () => new Date(time), pollMs: 5,
    installedProbe: () => ({ installed: true, version: 'fixture' }), runningProbe: () => { activityPolls++; return true } })
  const runtime = createRuntime({ adapters: [adapter], projection, now: () => time,
    onNotifications: batch => notices.push(...batch) })
  t.after(async () => { await runtime.stop(); db.close(); await rm(dir, { recursive: true, force: true }) })
  const running = () => runtime.feed().items.filter(row => row.src === 'workbuddy' && row.status === 'running')
  const row = id => runtime.feed().items.find(item => item.ref === createHash('sha256').update(id).digest('hex'))
  const waitPolls = async (count, label) => {
    const before = activityPolls
    await waitFor(() => activityPolls >= before + count, `${count} activity polls (${label})`)
  }

  const discovered = await runtime.start()
  await runtime.connect([select(discovered, 'workbuddy')])
  const titlePlan = runtime.titlePreview('workbuddy')
  await runtime.connect([{ src: 'workbuddy', allow: true, planId: titlePlan.planId }])

  time += 10
  for (let index = 0; index < 255; index++) {
    const id = `session-${String(index).padStart(3, '0')}`
    put.run(id, id, id, time)
  }
  await waitFor(() => running().length === 255, '255 WorkBuddy roots accepted')
  assert.equal(runtime.feed().coverage, undefined)

  time += 10
  const at256 = 'session-255'
  put.run(at256, at256, at256, time)
  await waitFor(() => running().length === 256, '256 WorkBuddy roots accepted')
  assert.equal(runtime.feed().coverage, undefined)

  time += 10
  const sentinel = 'session-254'
  put.run('session-256', 'session-256', 'session-256', time)
  await waitFor(() => running().length === 256 && runtime.feed().coverage?.completeness === 'partial',
    '257th root is explicit partial coverage, never an idle/complete snapshot')
  const sentinelHash = createHash('sha256').update(sentinel).digest('hex')
  assert.equal(snapshots.at(-1).events.length, 256)
  assert.equal(snapshots.at(-1).events.some(event => event.sessionId === sentinelHash), false,
    'the SQL capacity sentinel is not admitted as an event')
  assert.equal(runtime.feed().counts.running, 256, 'confirmed count never exceeds the 256-event cap')
  assert.equal(notices.length, 0)
  await waitPolls(3, 'repeated overflow remains stable')
  assert.equal(runtime.feed().counts.running, 256)
  assert.equal(runtime.feed().coverage?.reason, 'WORKBUDDY_CAPACITY')
  assert.equal(notices.length, 0)

  // Direct 257→256 recovery: the extra row disappears and all surviving rows
  // report fresh activity. The former SQL sentinel is now eligible normally.
  time += 1
  db.prepare('DELETE FROM sessions WHERE id=?').run('session-256')
  time += 1
  updateAll.run(time)
  await waitFor(() => running().length === 256 && runtime.feed().coverage === undefined,
    '256 roots atomically recover from partial coverage')
  assert.ok(row(sentinel), 'the former SQL sentinel returns only after it is within the accepted window')
  assert.equal(notices.length, 0, 'capacity recovery must not replay tasks as new completions')

  time += 1
  const firstDoneAt = time, firstRoot = 'session-000'
  update.run('completed', firstDoneAt, firstRoot)
  await waitFor(() => row(firstRoot)?.status === 'done' && running().length === 255 && notices.length === 1,
    'a task completes exactly once after overflow recovery')
  await waitPolls(3, 'same terminal remains idempotent')
  assert.equal(notices.length, 1)

  // Original activity timestamps govern expiry; poll time cannot renew roots.
  time += 90_001
  await waitFor(() => running().length === 0 && runtime.feed().counts.doneUnread === 0 &&
    runtime.feed().coverage === undefined, 'original task window expires to an empty complete view')
  assert.equal(notices.length, 1, 'expiry is withdrawal, not a synthetic completion')

  time += 1
  const fresh = 'session-257'
  put.run(fresh, fresh, fresh, time)
  await waitFor(() => running().length === 1, 'new root restores a trustworthy count after expiry')
  time += 1
  update.run('completed', time, fresh)
  await waitFor(() => running().length === 0 && row(fresh)?.status === 'done' && notices.length === 2,
    'new root completion produces one reminder')
  await waitPolls(3, 'fresh terminal snapshot remains idempotent')
  assert.equal(notices.length, 2)

  time += 1
  const deleted = 'session-delete'
  put.run(deleted, deleted, deleted, time)
  await waitFor(() => running().length === 1, 'separate root before physical deletion')
  db.prepare('DELETE FROM sessions WHERE id=?').run(deleted)
  await waitFor(() => running().length === 0 && !row(deleted), 'physical deletion withdraws without completion')
  assert.equal(notices.length, 2)
  await runtime.revoke('workbuddy')
  assert.equal(runtime.feed().items.length, 0, 'revocation clears projected rows')
  assert.equal(runtime.feed().coverage, undefined, 'revocation clears partial coverage')
})

test('WorkBuddy raw overflow survives terminal filtering at 0, 1, 255 and 256 visible roots', async t => {
  for (const visible of [0, 1, 255, 256]) await t.test(`${visible} visible roots`, async t => {
    let time = base, polls = 0, running = true
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'workbuddy-partial-coverage-')))
    const database = join(dir, 'workbuddy.db'), path = join(dir, '2026-12-11.jsonl')
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(database)
    db.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY,title,custom_title,status,last_activity_at,deleted_at,is_playground,is_background_automation,source_mode,visibility,conversation_origin,parent_session_id)')
    const put = db.prepare("INSERT INTO sessions(id,title,custom_title,status,last_activity_at,deleted_at,is_playground,is_background_automation,source_mode,visibility,conversation_origin,parent_session_id) VALUES(?,?,?, ?, ?, NULL,0,0,'craft',NULL,NULL,NULL)")
    const updateStatus = db.prepare('UPDATE sessions SET status=?,last_activity_at=? WHERE id=?')
    const core = createStandaloneProjection({ now: () => time })
    const accepted = [], notices = []
    const projection = { ...core, replaceWorkBuddyRoots(rows, metadata) {
      const record = { rows: structuredClone(rows), metadata: structuredClone(metadata) }
      accepted.push(record)
      record.result = core.replaceWorkBuddyRoots(rows, metadata)
      return record.result
    } }
    const adapter = createWorkBuddyAdapter({ auditDirectory: dir, database, now: () => new Date(time), pollMs: 5,
      installedProbe: () => ({ installed: true, version: 'fixture' }), runningProbe: () => { polls++; return running } })
    const runtime = createRuntime({ adapters: [adapter], projection, now: () => time,
      onNotifications: batch => notices.push(...batch) })
    t.after(async () => { await runtime.stop(); db.close(); await rm(dir, { recursive: true, force: true }) })

    let discovered = await runtime.start()
    await runtime.connect([select(discovered, 'workbuddy')])
    let titlePlan = runtime.titlePreview('workbuddy')
    await runtime.connect([{ src: 'workbuddy', allow: true, planId: titlePlan.planId }])
    core.setSourceConnected('codex', true)
    assert.equal(core.ingest({ src: 'codex', sessionId: `codex-${visible}`, root: true, kind: 'session', state: 'running', ts: time }), true)
    await writeFile(path, event('needs-approval', 1))
    await waitFor(() => runtime.feed().counts.approvals === 1, 'independent WorkBuddy approval')
    notices.length = 0

    time += 1000
    for (let index = 0; index < 257; index++) {
      const status = index < visible ? 'active' : 'completed'
      const stamp = time - index
      const id = `raw-${visible}-${String(index).padStart(3, '0')}`
      put.run(id, id, id, status, stamp)
    }
    await waitFor(() => runtime.feed().coverage?.completeness === 'partial' &&
      runtime.diagnostics().find(row => row.src === 'workbuddy')?.coverage?.completeness === 'partial',
      `explicit partial coverage after filtering to ${visible} roots`)
    const sourceRows = () => runtime.feed().items.filter(row => row.src === 'workbuddy' && row.kind === 'session')
    assert.equal(sourceRows().filter(row => row.status === 'running').length, visible,
      'post-filter row count may be any value from zero through 256')
    assert.deepEqual(runtime.feed().coverage, { completeness: 'partial', reason: 'WORKBUDDY_CAPACITY' })
    assert.deepEqual(runtime.diagnostics().find(row => row.src === 'workbuddy')?.coverage,
      { completeness: 'partial', reason: 'WORKBUDDY_CAPACITY' })
    assert.equal(runtime.feed().counts.running, visible + 1, 'other-source running evidence remains counted')
    assert.equal(runtime.feed().counts.approvals, 1, 'approval projection is independent of task coverage')
    assert.equal(notices.length, 0, 'unseen historical terminal rows are silent')
    assert.equal(accepted.at(-1).rows.length, visible)
    assert.deepEqual(accepted.at(-1).metadata.coverage,
      { completeness: 'partial', reason: 'WORKBUDDY_CAPACITY' }, 'coverage travels separately from visible rows')
    if (visible === 0) assert.equal(sourceRows().length, 0, 'partial zero uses no fabricated row')

    const previousPolls = polls
    await waitFor(() => polls > previousPolls + 1, 'repeated partial polling')
    assert.deepEqual(runtime.feed().coverage, { completeness: 'partial', reason: 'WORKBUDDY_CAPACITY' })
    assert.equal(notices.length, 0)

    if (visible === 0) {
      running = false
      await waitFor(() => runtime.feed().coverage?.reason === 'WORKBUDDY_UNAVAILABLE',
        'an absent WorkBuddy process cannot turn an empty partial snapshot into idle')
      assert.equal(runtime.feed().counts.running, 1, 'the unrelated Codex root survives WorkBuddy process loss')
      running = true
      await waitFor(() => runtime.feed().coverage?.reason === 'WORKBUDDY_CAPACITY',
        'coverage is refreshed when WorkBuddy returns')

      const unavailable = `${database}.unavailable`
      const acceptedBeforeDatabaseLoss = accepted.length
      await rename(database, unavailable)
      await waitFor(() => accepted.slice(acceptedBeforeDatabaseLoss).some(record =>
        record.metadata.coverage?.reason === 'WORKBUDDY_UNAVAILABLE' && record.result),
        'adapter submits an explicit unavailable snapshot')
      assert.deepEqual(runtime.feed().coverage, { completeness: 'partial', reason: 'WORKBUDDY_UNAVAILABLE' })
      assert.deepEqual(runtime.diagnostics().find(row => row.src === 'workbuddy')?.coverage,
        { completeness: 'partial', reason: 'WORKBUDDY_UNAVAILABLE' })
      assert.equal(runtime.feed().counts.running, 1, 'the unrelated Codex root survives WorkBuddy read loss')
      assert.equal(runtime.feed().counts.approvals, 1, 'approval state survives WorkBuddy activity read loss')
      assert.equal(notices.length, 0, 'database loss cannot synthesize a WorkBuddy result')
      await rename(unavailable, database)
      await waitFor(() => runtime.feed().coverage?.reason === 'WORKBUDDY_CAPACITY',
        'capacity state returns after the database is restored')

      await runtime.revoke('workbuddy')
      assert.equal(runtime.feed().coverage, undefined, 'revocation clears only WorkBuddy coverage')
      assert.equal(runtime.diagnostics().find(row => row.src === 'workbuddy')?.coverage, undefined)
      assert.equal(runtime.feed().counts.running, 1, 'revocation leaves the other source untouched')
      discovered = await runtime.discover()
      await runtime.connect([select(discovered, 'workbuddy')])
      titlePlan = runtime.titlePreview('workbuddy')
      await runtime.connect([{ src: 'workbuddy', allow: true, planId: titlePlan.planId }])
      await delay(25)
      assert.equal(runtime.feed().coverage, undefined, 'old overflow cannot contaminate a new authorization')
      assert.equal(notices.length, 0, 'regrant does not replay old terminal history')
    } else {
      const historical = db.prepare("DELETE FROM sessions WHERE status='completed'")
      historical.run()
      await waitFor(() => runtime.feed().coverage === undefined, 'coverage clears when raw query drops below the cap')
      assert.equal(runtime.diagnostics().find(row => row.src === 'workbuddy')?.coverage, undefined)
      assert.equal(runtime.feed().counts.running, visible + 1)
      assert.equal(runtime.feed().counts.approvals, 1)
      assert.equal(notices.length, 0)
    }

    let rootId
    if (visible > 0) rootId = `raw-${visible}-000`
    else {
      rootId = `fresh-${visible}`
      time += 1
      put.run(rootId, rootId, rootId, 'active', time)
      await waitFor(() => runtime.feed().counts.running === 2, 'fresh root after empty partial/regrant')
    }
    time += 1
    updateStatus.run('completed', time, rootId)
    const target = createHash('sha256').update(rootId).digest('hex')
    await waitFor(() => sourceRows().some(row => row.ref === target && row.status === 'done') && notices.length === 1,
      'completion after coverage recovery sends one notice')
    assert.equal(runtime.feed().counts.running, Math.max(1, visible), 'remaining roots and other source stay counted after completion')
    const finishedNotice = notices[0]
    assert.equal(finishedNotice.target.id, `workbuddy:${target}`)
    await delay(25)
    assert.equal(notices.length, 1, 'repeated terminal snapshots never duplicate a notice')
    assert.equal(runtime.feed().counts.approvals, visible === 0 ? 0 : 1)
  })
})

test('WorkBuddy process and database outages recover only on strict same-turn activity', async t => {
  for (const outageKind of ['process', 'database']) await t.test(`${outageKind} unavailable`, async t => {
    let time = base, running = true, polls = 0
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'workbuddy-outage-recovery-')))
    const database = join(dir, 'workbuddy.db')
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(database)
    db.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY,title,custom_title,status,last_activity_at,deleted_at,is_playground,is_background_automation,source_mode,visibility,conversation_origin,parent_session_id)')
    const insert = db.prepare("INSERT INTO sessions(id,title,custom_title,status,last_activity_at,deleted_at,is_playground,is_background_automation,source_mode,visibility,conversation_origin,parent_session_id) VALUES(?,?,?, ?, ?, NULL,0,0,'craft',NULL,NULL,NULL)")
    const setState = db.prepare('UPDATE sessions SET status=?,last_activity_at=? WHERE id=?')
    const core = createStandaloneProjection({ now: () => time })
    core.setSourceConnected('codex', true)
    assert.equal(core.ingest({ src: 'codex', sessionId: 'outage-independent-codex', eventId: 'codex-before-outage',
      root: true, kind: 'session', state: 'running', ts: time }), true)
    const accepted = []
    const projection = { ...core, replaceWorkBuddyRoots(rows, metadata) {
      const result = core.replaceWorkBuddyRoots(rows, metadata)
      if (result) accepted.push({ rows: structuredClone(rows), metadata: structuredClone(metadata) })
      return result
    } }
    const notices = []
    const adapter = createWorkBuddyAdapter({ auditDirectory: dir, database, now: () => new Date(time), pollMs: 5,
      installedProbe: () => ({ installed: true, version: 'fixture' }), runningProbe: () => { polls++; return running } })
    const runtime = createRuntime({ adapters: [adapter], projection, now: () => time,
      onNotifications: batch => notices.push(...batch) })
    t.after(async () => { await runtime.stop(); db.close(); await rm(dir, { recursive: true, force: true }) })

    let discovered = await runtime.start()
    await runtime.connect([select(discovered, 'workbuddy')])
    const titlePlan = runtime.titlePreview('workbuddy')
    await runtime.connect([{ src: 'workbuddy', allow: true, planId: titlePlan.planId }])
    time += 1000
    const a = 'outage-root-a', b = 'outage-root-b'
    const rootA = createHash('sha256').update(a).digest('hex')
    const rootB = createHash('sha256').update(b).digest('hex')
    insert.run(a, a, a, 'active', time)
    // Historical terminal rows keep the same synthetic raw-query overflow path
    // used by R12, without creating projected tasks or completion evidence.
    for (let index = 0; index < 256; index++) {
      const id = `outage-history-${String(index).padStart(3, '0')}`
      insert.run(id, id, id, 'completed', time - index - 1)
    }
    const workbuddy = () => runtime.feed().items.filter(row => row.src === 'workbuddy' && row.kind === 'session')
    const row = id => workbuddy().find(item => item.ref === id)
    await waitFor(() => runtime.feed().coverage?.reason === 'WORKBUDDY_CAPACITY' && row(rootA)?.status === 'running',
      'initial capacity-partial WorkBuddy root')
    assert.equal(runtime.feed().counts.running, 2, 'the concurrent Codex root is independent')
    assert.deepEqual(runtime.diagnostics().find(item => item.src === 'workbuddy')?.coverage,
      { completeness: 'partial', reason: 'WORKBUDDY_CAPACITY' })
    assert.equal(notices.length, 0, 'history-only terminal rows stay silent')

    time += 1000
    let movedDatabase
    if (outageKind === 'process') running = false
    else {
      movedDatabase = `${database}.unavailable`
      await rename(database, movedDatabase)
    }
    await waitFor(() => runtime.feed().coverage?.reason === 'WORKBUDDY_UNAVAILABLE' && row(rootA)?.status === 'unknown',
      `${outageKind} loss produces unknown, not running`)
    assert.equal(runtime.feed().counts.running, 1, 'WorkBuddy outage must not hide the Codex root')
    assert.deepEqual(runtime.diagnostics().find(item => item.src === 'workbuddy')?.coverage,
      { completeness: 'partial', reason: 'WORKBUDDY_UNAVAILABLE' })
    assert.equal(notices.length, 0)

    const firstFailureAt = time
    const afterFirstFailure = structuredClone(runtime.feed())
    const acceptedBeforeRepeat = accepted.length
    time += 1000
    if (outageKind === 'process') running = false
    // The database path stays unavailable in this repeated-failure cycle.
    await waitFor(() => accepted.length > acceptedBeforeRepeat,
      `${outageKind} repeated failure reaches projection despite an unchanged signature`)
    const secondFailureAt = time
    assert.ok(accepted.at(-1).metadata.observedAt > accepted[acceptedBeforeRepeat - 1].metadata.observedAt,
      'each failure advances the private observation fence')
    assert.deepEqual(runtime.feed(), afterFirstFailure,
      'advancing private outage evidence does not change visible rows or redraw another source')
    assert.equal(runtime.feed().counts.running, 1)
    assert.equal(notices.length, 0, 'repeated failures do not create notices')

    if (outageKind === 'process') running = true
    else await rename(movedDatabase, database)
    await waitFor(() => runtime.feed().coverage?.reason === 'WORKBUDDY_CAPACITY',
      `${outageKind} availability restores the capacity coverage label`)
    assert.equal(row(rootA)?.status, 'unknown', 'same unchanged source timestamp cannot revive the root')
    assert.equal(runtime.feed().counts.running, 1, 'source availability alone is not execution evidence')
    assert.deepEqual(runtime.diagnostics().find(item => item.src === 'workbuddy')?.coverage,
      { completeness: 'partial', reason: 'WORKBUDDY_CAPACITY' })

    const submitActivity = async (timestamp, label, expectUpdate = false) => {
      const before = accepted.length
      time = Math.max(time, timestamp)
      setState.run('active', timestamp, a)
      if (expectUpdate) await waitFor(() => accepted.slice(before).some(record => record.rows.some(item =>
        item.sessionId === rootA && item.ts === timestamp)), label)
      else {
        const sinceWrite = polls
        await waitFor(() => polls >= sinceWrite + 2, label)
        assert.ok(accepted.slice(before).every(record => !record.rows.some(item => item.sessionId === rootA && item.ts === timestamp)),
          'unconfirmed source time is not committed as a new activity baseline')
      }
    }
    await submitActivity(firstFailureAt - 1, 'pre-outage activity is observed')
    assert.equal(row(rootA)?.status, 'unknown')
    assert.equal(runtime.feed().counts.running, 1)
    await submitActivity(firstFailureAt + 500, 'activity between failures is observed')
    assert.equal(row(rootA)?.status, 'unknown', 'activity between failures is not newer than the latest outage')
    assert.equal(runtime.feed().counts.running, 1)
    await submitActivity(secondFailureAt, 'activity equal to the last outage is observed')
    assert.equal(row(rootA)?.status, 'unknown', 'equal-boundary activity cannot recover')
    assert.equal(runtime.feed().counts.running, 1)
    await submitActivity(secondFailureAt + 1, 'strictly newer activity is observed', true)
    assert.equal(row(rootA)?.status, 'running', `strictly newer same-turn evidence restores root: ${JSON.stringify(accepted.at(-1))}`)
    assert.equal(runtime.feed().counts.running, 2, 'Codex count is preserved during WorkBuddy recovery')
    assert.deepEqual(runtime.feed().coverage, { completeness: 'partial', reason: 'WORKBUDDY_CAPACITY' })
    const repeatPolls = polls
    await waitFor(() => polls > repeatPolls + 1, 'repeated unchanged active snapshots')
    assert.equal(runtime.feed().counts.running, 2, 'repeated same timestamp is not another root')
    assert.equal(notices.length, 0)

    time += 1
    insert.run(b, b, b, 'active', time)
    await waitFor(() => runtime.feed().counts.running === 3 && row(rootB)?.status === 'running',
      'an independent root joins the recovered root')
    time += 1
    const turnA = row(rootA).turnKey
    setState.run('completed', time, a)
    await waitFor(() => runtime.feed().counts.running === 2 && row(rootA)?.status === 'done' && notices.length === 1,
      'first recovered root completes with one notice')
    const firstFinish = time
    assert.equal(notices[0].target.id, `workbuddy:${rootA}`)
    assert.equal(notices[0].completion.id, notices[0].target.id)
    assert.equal(notices[0].completion.turnKey, turnA)
    assert.equal(notices[0].completion.finishedAt, firstFinish)
    await delay(25)
    assert.equal(notices.length, 1, 'repeated first completion does not duplicate its notice')
    time += 1
    const turnB = row(rootB).turnKey
    setState.run('completed', time, b)
    await waitFor(() => runtime.feed().counts.running === 1 && row(rootB)?.status === 'done' && notices.length === 2,
      'second root completes with its own notice')
    const secondFinish = time
    assert.equal(notices[1].target.id, `workbuddy:${rootB}`)
    assert.equal(notices[1].completion.id, notices[1].target.id)
    assert.equal(notices[1].completion.turnKey, turnB)
    assert.equal(notices[1].completion.finishedAt, secondFinish)
    await delay(25)
    assert.equal(notices.length, 2, 'repeated second completion does not duplicate its notice')

    time += 1
    setState.run('active', time, b)
    await waitFor(() => runtime.feed().counts.running === 2 && row(rootB)?.status === 'running',
      'new epoch of the same root starts independently')
    const nextTurnAt = time
    setState.run('completed', secondFinish, b)
    await delay(30)
    assert.equal(runtime.feed().counts.running, 2, 'old terminal timestamp cannot displace the new epoch')
    assert.equal(row(rootB)?.status, 'running')
    assert.equal(notices.length, 2, 'old terminal evidence cannot create a new notice')

    time = nextTurnAt + 90_001
    time += 1000
    assert.equal(core.ingest({ src: 'codex', sessionId: 'outage-independent-codex', eventId: 'codex-after-turn',
      root: true, kind: 'session', state: 'running', ts: time }), true)
    await waitFor(() => runtime.feed().counts.running === 1 && row(rootB) === undefined,
      'unrefreshed new epoch expires at its original activity window')
    await waitFor(() => runtime.feed().coverage === undefined &&
      runtime.diagnostics().find(item => item.src === 'workbuddy')?.coverage === undefined,
      'complete coverage returns when the raw activity window empties')
    assert.equal(notices.length, 2, 'expiry is not a completion')
    await runtime.revoke('workbuddy')
    assert.equal(runtime.feed().coverage, undefined, 'revocation clears source-level coverage')
    assert.equal(workbuddy().length, 0, 'revocation clears WorkBuddy rows')
    discovered = await runtime.discover()
    await runtime.connect([select(discovered, 'workbuddy')])
    const newTitlePlan = runtime.titlePreview('workbuddy')
    await runtime.connect([{ src: 'workbuddy', allow: true, planId: newTitlePlan.planId }])
    await delay(40)
    assert.equal(runtime.feed().counts.running, 1, 'regrant cannot resurrect old WorkBuddy timestamps or erase Codex')
    assert.equal(notices.length, 2, 'regrant cannot replay prior completion history')
  })
})

test('R14 capacity eviction and repeated outages preserve WorkBuddy epoch fences and one completion', async t => {
  for (const order of ['capacity-first', 'outage-first']) for (const outageKind of ['process', 'database']) {
    await t.test(`${order}/${outageKind}`, async t => {
      let time = base + 1000, running = true, polls = 0
      const dir = await realpath(await mkdtemp(join(tmpdir(), 'workbuddy-outage-capacity-')))
      const database = join(dir, 'workbuddy.db')
      const { DatabaseSync } = await import('node:sqlite')
      const db = new DatabaseSync(database)
      db.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY,title,custom_title,status,last_activity_at,deleted_at,is_playground,is_background_automation,source_mode,visibility,conversation_origin,parent_session_id)')
      const put = db.prepare("INSERT OR REPLACE INTO sessions(id,title,custom_title,status,last_activity_at,deleted_at,is_playground,is_background_automation,source_mode,visibility,conversation_origin,parent_session_id) VALUES(?,?,?, ?, ?, NULL,0,0,'craft',NULL,NULL,NULL)")
      const update = db.prepare('UPDATE sessions SET status=?,last_activity_at=? WHERE id=?')
      const core = createStandaloneProjection({ now: () => time })
      core.setSourceConnected('codex', true)
      assert.equal(core.ingest({ src: 'codex', sessionId: `r14-codex-${order}-${outageKind}`, eventId: 'independent',
        root: true, kind: 'session', state: 'running', ts: time }), true)
      const accepted = [], notices = []
      const projection = { ...core, replaceWorkBuddyRoots(rows, metadata) {
        const result = core.replaceWorkBuddyRoots(rows, metadata)
        if (result) accepted.push({ rows: structuredClone(rows), metadata: structuredClone(metadata) })
        return result
      } }
      const adapter = createWorkBuddyAdapter({ auditDirectory: dir, database, now: () => new Date(time), pollMs: 5,
        installedProbe: () => ({ installed: true, version: 'fixture' }), runningProbe: () => { polls++; return running } })
      const runtime = createRuntime({ adapters: [adapter], projection, now: () => time,
        onNotifications: batch => notices.push(...batch) })
      t.after(async () => { await runtime.stop(); db.close(); await rm(dir, { recursive: true, force: true }) })

      let discovered = await runtime.start()
      await runtime.connect([select(discovered, 'workbuddy')])
      const plan = runtime.titlePreview('workbuddy')
      await runtime.connect([{ src: 'workbuddy', allow: true, planId: plan.planId }])
      time += 10
      const rootId = `r14-root-${order}-${outageKind}`
      const rootHash = createHash('sha256').update(rootId).digest('hex')
      put.run(rootId, rootId, rootId, 'active', time)
      const wbRow = () => runtime.feed().items.find(row => row.src === 'workbuddy' && row.ref === rootHash)
      await waitFor(() => wbRow()?.status === 'running', 'initial authorized root')
      const originalTurn = wbRow().turnKey
      assert.equal(runtime.feed().counts.running, 2, 'Codex and WorkBuddy start independently')

      const addHistory = () => {
        for (let i = 0; i < 256; i++) {
          const id = `r14-history-${order}-${outageKind}-${String(i).padStart(3, '0')}`
          put.run(id, id, id, 'completed', time - 256 + i)
        }
      }
      const makeUnavailable = async moved => {
        if (outageKind === 'process') running = false
        else if (!moved.path) {
          moved.path = `${database}.offline`
          await rename(database, moved.path)
        }
        const before = accepted.length
        time += 100
        await waitFor(() => accepted.slice(before).some(record =>
          record.metadata.coverage?.reason === 'WORKBUDDY_UNAVAILABLE'), 'first explicit unavailable observation')
        const firstAt = time
        const beforeRepeat = accepted.length
        time += 100
        await waitFor(() => accepted.length > beforeRepeat &&
          accepted.at(-1).metadata.coverage?.reason === 'WORKBUDDY_UNAVAILABLE', 'second unavailable observation')
        assert.ok(accepted.at(-1).metadata.observedAt > accepted[beforeRepeat - 1].metadata.observedAt)
        assert.equal(wbRow()?.status, 'unknown')
        assert.equal(runtime.feed().counts.running, 1, 'only the unaffected Codex root remains running')
        assert.deepEqual(notices, [], 'outage and repeated fence updates do not invent results')
        return { firstAt, secondAt: time, moved }
      }
      const restore = async moved => {
        if (outageKind === 'process') running = true
        else if (moved.path) { await rename(moved.path, database); moved.path = undefined }
      }

      let moved = {}
      if (order === 'capacity-first') {
        time += 400
        addHistory()
        await waitFor(() => runtime.feed().coverage?.reason === 'WORKBUDDY_CAPACITY' &&
          wbRow()?.status === 'unknown', '257th sentinel evicts the running row as unknown')
        assert.equal(runtime.feed().counts.running, 1, 'the sentinel is not counted as running')
        assert.equal(wbRow().turnKey, originalTurn)
        const fences = await makeUnavailable(moved)
        await restore(fences.moved)
        db.prepare("DELETE FROM sessions WHERE status='completed'").run()
        time += 1
        await waitFor(() => runtime.feed().coverage === undefined, 'capacity rows removed to full coverage')
        assert.equal(wbRow()?.status, 'unknown', 'old activity after two failures stays unknown')
        assert.equal(wbRow()?.turnKey, originalTurn, 'capacity eviction does not change epoch')
        assert.equal(runtime.feed().counts.running, 1, 'stale activity cannot be counted after complete coverage returns')
        assert.deepEqual(notices, [])
      } else {
        const fences = await makeUnavailable(moved)
        moved = fences.moved
        await restore(moved)
        time += 300
        addHistory()
        await waitFor(() => runtime.feed().coverage?.reason === 'WORKBUDDY_CAPACITY' &&
          wbRow()?.status === 'unknown', 'capacity eviction follows repeated outage without clearing its fence')
        assert.equal(runtime.feed().counts.running, 1)
        assert.equal(wbRow().turnKey, originalTurn)
        time += 1
        const resumedAt = time
        update.run('active', resumedAt, rootId)
        await waitFor(() => wbRow()?.status === 'running', 'strictly newer same-turn activity recovers after capacity eviction')
        assert.equal(wbRow().turnKey, originalTurn, 'recovery keeps the original epoch across sentinel eviction')
        assert.equal(runtime.feed().counts.running, 2)
        assert.deepEqual(runtime.feed().coverage, { completeness: 'partial', reason: 'WORKBUDDY_CAPACITY' })
        time += 1
        const finishedAt = time
        update.run('completed', finishedAt, rootId)
        await waitFor(() => wbRow()?.status === 'done' && notices.length === 1,
          'recovered same epoch completes with one notice')
        assert.equal(runtime.feed().counts.running, 1, 'completion leaves the other source unchanged')
        assert.equal(notices[0].target.id, `workbuddy:${rootHash}`)
        assert.equal(notices[0].completion.id, notices[0].target.id)
        assert.equal(notices[0].completion.turnKey, originalTurn)
        assert.equal(notices[0].completion.finishedAt, finishedAt)
        const pollsBeforeRepeat = polls
        await waitFor(() => polls > pollsBeforeRepeat + 1, 'repeated terminal polls')
        assert.equal(notices.length, 1, 'same terminal is notified exactly once')
      }
      await runtime.revoke('workbuddy')
      assert.equal(runtime.feed().counts.running, 1, 'revocation does not alter Codex state')
      discovered = await runtime.discover()
      assert.ok(discovered.some(row => row.src === 'workbuddy'))
    })
  }
})

test('R15 full active capacity preserves bounded identity fences across repeated outages', async t => {
  for (const order of ['capacity-first', 'outage-first']) for (const outageKind of ['process', 'database']) {
    await t.test(`${order}/${outageKind}`, async t => {
      let time = base + 10_000, running = true, polls = 0, rejectNext = false, rejected = 0
      const dir = await realpath(await mkdtemp(join(tmpdir(), 'workbuddy-r15-full-')))
      const database = join(dir, 'workbuddy.db')
      const { DatabaseSync } = await import('node:sqlite')
      const db = new DatabaseSync(database)
      db.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY,title,custom_title,status,last_activity_at,deleted_at,is_playground,is_background_automation,source_mode,visibility,conversation_origin,parent_session_id)')
      const put = db.prepare("INSERT OR REPLACE INTO sessions(id,title,custom_title,status,last_activity_at,deleted_at,is_playground,is_background_automation,source_mode,visibility,conversation_origin,parent_session_id) VALUES(?,?,?, ?, ?, NULL,0,0,'craft',NULL,NULL,NULL)")
      const update = db.prepare('UPDATE sessions SET status=?,last_activity_at=? WHERE id=?')
      const core = createStandaloneProjection({ now: () => time })
      core.setSourceConnected('codex', true)
      assert.equal(core.ingest({ src: 'codex', sessionId: `r15-codex-${order}-${outageKind}`, eventId: 'independent',
        root: true, kind: 'session', state: 'running', ts: time }), true)
      const accepted = [], notices = []
      const projection = { ...core, replaceWorkBuddyRoots(rows, metadata) {
        if (rejectNext) { rejectNext = false; rejected++; return false }
        const result = core.replaceWorkBuddyRoots(rows, metadata)
        if (result) accepted.push({ rows: structuredClone(rows), fences: structuredClone(rows.identityFences ?? []), metadata: structuredClone(metadata) })
        return result
      } }
      const adapter = createWorkBuddyAdapter({ auditDirectory: dir, database, now: () => new Date(time), pollMs: 5,
        installedProbe: () => ({ installed: true, version: 'fixture' }), runningProbe: () => { polls++; return running } })
      const runtime = createRuntime({ adapters: [adapter], projection, now: () => time,
        onNotifications: batch => notices.push(...batch) })
      t.after(async () => { await runtime.stop(); db.close(); await rm(dir, { recursive: true, force: true }) })

      let discovered = await runtime.start()
      await runtime.connect([select(discovered, 'workbuddy')])
      const plan = runtime.titlePreview('workbuddy')
      await runtime.connect([{ src: 'workbuddy', allow: true, planId: plan.planId }])
      const rootId = `r15-root-${order}-${outageKind}`
      const rootHash = createHash('sha256').update(rootId).digest('hex')
      time += 10
      put.run(rootId, rootId, rootId, 'active', time)
      const wbRow = () => runtime.feed().items.find(row => row.src === 'workbuddy' && row.ref === rootHash)
      await waitFor(() => wbRow()?.status === 'running', 'R15 initial authorized root')
      const originalTurn = wbRow().turnKey
      const originalTs = time
      assert.equal(runtime.feed().counts.running, 2, 'Codex and WorkBuddy start independently')

      const addActiveFullSet = () => {
        time += 400
        for (let i = 0; i < 256; i++) {
          const id = `r15-fill-${order}-${outageKind}-${String(i).padStart(3, '0')}`
          put.run(id, id, id, 'active', time - 256 + i)
        }
      }
      const makeUnavailable = async moved => {
        if (outageKind === 'process') running = false
        else if (!moved.path) { moved.path = `${database}.offline`; await rename(database, moved.path) }
        for (let pass = 0; pass < 2; pass++) {
          const before = accepted.length
          time += 100
          await waitFor(() => accepted.slice(before).some(record => record.metadata.coverage?.reason === 'WORKBUDDY_UNAVAILABLE'),
            `R15 outage observation ${pass + 1}`)
        }
        const outageRecords = accepted.filter(record => record.metadata.coverage?.reason === 'WORKBUDDY_UNAVAILABLE')
        if (order === 'capacity-first') {
          assert.ok(outageRecords.slice(-2).every(record => record.fences.length === 1 && record.fences[0].sessionId === rootHash),
            'the exact omitted epoch identity remains privately fenced on both failure observations')
        } else {
          assert.ok(outageRecords.slice(-2).every(record => record.rows.some(row => row.sessionId === rootHash && row.epochId)),
            'before capacity eviction, outage observations retain the explicit root epoch as a visible unknown')
        }
        assert.equal(wbRow()?.turnKey, originalTurn)
        assert.equal(notices.length, 0, 'unknown and fence changes never manufacture results')
        return moved
      }
      const restore = async moved => {
        if (outageKind === 'process') running = true
        else if (moved.path) { await rename(moved.path, database); moved.path = undefined }
      }

      let moved = {}
      if (order === 'capacity-first') {
        addActiveFullSet()
        rejectNext = true
        await waitFor(() => runtime.feed().coverage?.reason === 'WORKBUDDY_CAPACITY' && wbRow()?.status === 'unknown',
          'full active set evicts root as unknown after rejected callback retry')
        assert.equal(rejected, 1, 'rejected snapshot is retried without committing its identity baseline')
        assert.equal(runtime.feed().counts.running, 257, 'only the 256 selected WorkBuddy roots plus Codex count')
        assert.equal(wbRow().turnKey, originalTurn)
        assert.equal(accepted.at(-1).fences.length, 1)
        moved = await makeUnavailable(moved)
        await restore(moved)
        db.prepare("DELETE FROM sessions WHERE id LIKE 'r15-fill-%'").run()
        time += 1
        await waitFor(() => runtime.feed().coverage === undefined, 'full coverage returns after filler roots are deleted')
        assert.equal(wbRow()?.status, 'unknown', 'old activity after two outages cannot revive the evicted root')
        assert.equal(wbRow()?.turnKey, originalTurn)
        assert.equal(runtime.feed().counts.running, 1, 'only unrelated Codex remains live after complete snapshot')
        assert.equal(notices.length, 0)
        db.prepare('DELETE FROM sessions WHERE id=?').run(rootId)
        time += 1
        await waitFor(() => wbRow() === undefined, 'true deletion withdraws the fenced root without completion')
        assert.equal(notices.length, 0)
        const expiringId = `r15-expiring-${order}-${outageKind}`
        const expiringHash = createHash('sha256').update(expiringId).digest('hex')
        time += 1
        const expiringAt = time
        put.run(expiringId, expiringId, expiringId, 'active', expiringAt)
        const expiringRow = () => runtime.feed().items.find(row => row.src === 'workbuddy' && row.ref === expiringHash)
        await waitFor(() => expiringRow()?.status === 'running', 'independent unexpired root enters after capacity recovery')
        time = expiringAt + 90_001
        await waitFor(() => expiringRow() === undefined, 'identity fence expires at the original activity TTL')
        assert.equal(notices.length, 0, 'original-TTL expiry is not a synthetic completion')
      } else {
        moved = await makeUnavailable(moved)
        await restore(moved)
        addActiveFullSet()
        rejectNext = true
        await waitFor(() => runtime.feed().coverage?.reason === 'WORKBUDDY_CAPACITY' && wbRow()?.status === 'unknown',
          'full active set follows outage and rejected snapshot is retried')
        assert.equal(rejected, 1)
        assert.equal(wbRow().turnKey, originalTurn, 'capacity omission retains exact original turn identity')
        assert.equal(accepted.at(-1).fences.length, 1, 'the exact original epoch moves to the private fence at full capacity')
        assert.equal(runtime.feed().counts.running, 257)
        time += 1
        const resumedAt = time
        update.run('active', resumedAt, rootId)
        await waitFor(() => wbRow()?.status === 'running' && wbRow()?.turnKey === originalTurn,
          'strictly newer same-authority root activity recovers its original epoch')
        assert.equal(runtime.feed().counts.running, 257, 'the reactivated root replaces one sentinel and remains within the 256-source-root cap')
        time += 1
        const finishedAt = time
        update.run('completed', finishedAt, rootId)
        await waitFor(() => wbRow()?.status === 'done' && notices.length === 1,
          'recovered exact epoch completes and notifies once')
        assert.equal(notices[0].target.id, `workbuddy:${rootHash}`)
        assert.equal(notices[0].completion.id, notices[0].target.id)
        assert.equal(notices[0].completion.turnKey, originalTurn)
        assert.equal(notices[0].completion.finishedAt, finishedAt)
        const nextEpochAt = time + 1
        update.run('active', nextEpochAt, rootId)
        time = nextEpochAt
        await waitFor(() => wbRow()?.status === 'running', 'a later same-row task starts as a distinct epoch')
        assert.notEqual(wbRow().turnKey, originalTurn)
        update.run('completed', finishedAt, rootId)
        await delay(30)
        assert.equal(wbRow()?.status, 'running', 'late old-turn completion cannot displace the next epoch')
        assert.equal(notices.length, 1, 'late old-turn completion cannot duplicate the exact notice')
      }
      await runtime.revoke('workbuddy')
      assert.equal(runtime.feed().counts.running, 1, 'revocation leaves independent Codex running')
      discovered = await runtime.discover()
      assert.ok(discovered.some(row => row.src === 'workbuddy'))
    })
  }
})

test('R16 equal outage activity and completed roots cannot reject an unrelated full batch', async t => {
  for (const phase of ['process', 'database', 'terminal', 'expiry']) await t.test(phase, async t => {
    let time = base, running = true, polls = 0, rejectNext = false
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'workbuddy-r16-boundary-')))
    const database = join(dir, 'workbuddy.db')
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(database)
    db.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY,title,custom_title,status,last_activity_at,deleted_at,is_playground,is_background_automation,source_mode,visibility,conversation_origin,parent_session_id)')
    const upsert = db.prepare("INSERT OR REPLACE INTO sessions VALUES (?, 'fixture',NULL,?,?,NULL,0,0,'craft',NULL,NULL,NULL)")
    const hash = id => createHash('sha256').update(id).digest('hex')
    const origin = hash('live'), peer = hash('peer'), notices = [], calls = []
    const core = createStandaloneProjection({ now: () => time })
    const projection = { ...core, replaceWorkBuddyRoots(rows, metadata) {
      const forced = rejectNext && metadata.coverage?.reason === 'WORKBUDDY_CAPACITY'
      if (forced) rejectNext = false
      const accepted = !forced && core.replaceWorkBuddyRoots(rows, metadata)
      calls.push({ size: rows.length, coverage: metadata.coverage, observedAt: metadata.observedAt,
        fences: rows.identityFences, forced, accepted, rejectedSnapshot: forced ? core.snapshot() : undefined })
      return accepted
    } }
    const adapter = createWorkBuddyAdapter({ auditDirectory: dir, database, now: () => new Date(time), pollMs: 10,
      installedProbe: () => ({ installed: true, version: 'fixture' }), runningProbe: () => { polls++; return running } })
    const runtime = createRuntime({ adapters: [adapter], projection, now: () => time,
      onNotifications: batch => notices.push(...batch) })
    t.after(async () => { await runtime.stop(); db.close(); await rm(dir, { recursive: true, force: true }) })
    const discovered = await runtime.start()
    await runtime.connect([select(discovered, 'workbuddy')])
    await runtime.connect([{ src: 'workbuddy', allow: true, planId: runtime.titlePreview('workbuddy').planId }])
    const feed = () => runtime.feed()
    const row = key => feed().items.find(item => item.ref === key)
    const diagCoverage = () => runtime.diagnostics().find(item => item.src === 'workbuddy')?.coverage
    const partial = { completeness: 'partial', reason: 'WORKBUDDY_CAPACITY' }
    const originTs = (time += 1000)
    upsert.run('live', 'active', originTs)
    await waitFor(() => row(origin)?.status === 'running', 'original authorized root')
    const turn = row(origin).turnKey
    let done = 0, terminalAt
    if (phase === 'terminal') {
      terminalAt = (time += 1000)
      upsert.run('live', 'completed', terminalAt)
      await waitFor(() => row(origin)?.status === 'done' && notices.length === 1, 'original completion')
      done = 1
    } else {
      if (phase === 'database') await rename(database, `${database}.offline`)
      else running = false
      for (let index = 0; index < 2; index++) {
        const outageAt = (time += 1000)
        await waitFor(() => calls.some(call => call.accepted && call.observedAt === outageAt &&
          call.coverage?.reason === 'WORKBUDDY_UNAVAILABLE'), 'accepted outage at exact clock boundary')
      }
      const equal = time
      time += 1000
      if (phase === 'database') await rename(`${database}.offline`, database)
      upsert.run('live', 'active', equal)
      running = true
      const beforeEqual = polls
      await waitFor(() => polls >= beforeEqual + 2 && feed().coverage === undefined && diagCoverage() === undefined,
        'observed equal source activity')
      assert.equal(row(origin).status, 'unknown')
      assert.equal(row(origin).updatedAt, originTs)
      assert.equal(notices.length, 0)
    }
    time += 1000
    db.exec('BEGIN')
    for (let index = 0; index < 255; index++) upsert.run(`filler-${index}`, 'active', time)
    upsert.run('peer', 'active', time)
    db.exec('COMMIT')
    rejectNext = true
    await waitFor(() => calls.some(call => call.forced), 'synthetic callback rejection')
    const forced = calls.find(call => call.forced)
    assert.equal(forced.rejectedSnapshot.coverage, undefined, 'rejection must not publish coverage')
    assert.equal(forced.rejectedSnapshot.counts.running, 0)
    await waitFor(() => feed().counts.running === 256, 'valid 256-row snapshot retry')
    const retried = calls.find(call => call.accepted && call.coverage?.reason === partial.reason)
    assert.deepEqual(retried.fences, forced.fences, 'rejection did not advance the adapter fence baseline')
    assert.equal(retried.fences.length, phase === 'terminal' ? 0 : 1)
    if (phase !== 'terminal') assert.equal(retried.fences[0].ts, originTs)
    assert.equal(retried.size, 256)
    assert.deepEqual(feed().coverage, partial)
    assert.deepEqual(diagCoverage(), partial)
    assert.equal(row(origin).status, phase === 'terminal' ? 'done' : 'unknown')
    assert.equal(row(origin).turnKey, turn)
    const peerTurn = row(peer).turnKey
    const finish = (time += 1000)
    upsert.run('peer', 'completed', finish)
    await waitFor(() => feed().counts.running === 255 && notices.length === done + 1, 'unrelated peer completion')
    assert.deepEqual(feed().coverage, partial)
    assert.deepEqual(diagCoverage(), partial)
    const { target, completion } = notices.at(-1)
    assert.equal(target.id, `workbuddy:${peer}`)
    assert.equal(completion.id, target.id)
    assert.equal(target.turnKey, peerTurn)
    assert.equal(completion.turnKey, peerTurn)
    assert.equal(target.updatedAt, finish)
    assert.equal(completion.finishedAt, finish)
    const beforeRepeat = polls
    await waitFor(() => polls > beforeRepeat + 1, 'repeated unchanged polls')
    assert.equal(notices.length, done + 1)
    db.exec("DELETE FROM sessions WHERE id LIKE 'filler-%'")
    time += 1000
    await waitFor(() => feed().coverage === undefined && diagCoverage() === undefined, 'complete snapshot after capacity')
    assert.equal(feed().counts.running, 0)
    assert.equal(row(origin)?.updatedAt, terminalAt ?? originTs, 'no TTL extension, terminal resurrection or duplicate completion')
    if (phase === 'expiry') {
      time = originTs + 90_000
      const beforeExpiry = polls
      await waitFor(() => polls > beforeExpiry + 3, 'recheck after original activity expires')
      assert.equal(row(origin), undefined, 'a rejected equal stamp cannot add a fresh root after expiry')
      assert.equal(feed().counts.running, 0)
      assert.equal(notices.length, 1)
    } else if (phase !== 'terminal') {
      upsert.run('live', 'active', ++time)
      await waitFor(() => row(origin)?.status === 'running', 'strict new same-turn activity')
      assert.equal(row(origin).turnKey, turn)
      upsert.run('live', 'completed', ++time)
      await waitFor(() => notices.length === done + 2, 'strict recovery can complete exactly once')
      assert.equal(notices.at(-1).completion.turnKey, turn)
    }
    assert.equal(notices.filter(notice => notice.target.id === `workbuddy:${peer}`).length, 1)
  })
})

test('R15 control: 255 live roots plus one historical completion stays complete', async t => {
  let time = base + 1000
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'workbuddy-r15-control-')))
  const database = join(dir, 'workbuddy.db')
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(database)
  db.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY,title,custom_title,status,last_activity_at,deleted_at,is_playground,is_background_automation,source_mode,visibility,conversation_origin,parent_session_id)')
  const put = db.prepare("INSERT INTO sessions(id,title,custom_title,status,last_activity_at,deleted_at,is_playground,is_background_automation,source_mode,visibility,conversation_origin,parent_session_id) VALUES(?,?,?, ?, ?, NULL,0,0,'craft',NULL,NULL,NULL)")
  const adapter = createWorkBuddyAdapter({ auditDirectory: dir, database, now: () => new Date(time), pollMs: 5,
    installedProbe: () => ({ installed: true, version: 'fixture' }), runningProbe: () => true })
  const core = createStandaloneProjection({ now: () => time }), accepted = []
  const projection = { ...core, replaceWorkBuddyRoots(rows, metadata) {
    accepted.push({ rows: structuredClone(rows), metadata: structuredClone(metadata) })
    return core.replaceWorkBuddyRoots(rows, metadata)
  } }
  const runtime = createRuntime({ adapters: [adapter], projection, now: () => time })
  t.after(async () => { await runtime.stop(); db.close(); await rm(dir, { recursive: true, force: true }) })
  let discovered = await runtime.start()
  await runtime.connect([select(discovered, 'workbuddy')])
  const plan = runtime.titlePreview('workbuddy')
  assert.ok(plan.reads.includes(database), 'the explicit title grant includes the synthetic activity database')
  await runtime.connect([{ src: 'workbuddy', allow: true, planId: plan.planId }])
  time += 10_000
  db.exec('BEGIN IMMEDIATE')
  for (let index = 0; index < 255; index++) {
    const id = `r15-control-live-${String(index).padStart(3, '0')}`
    put.run(id, id, id, 'active', time - index)
  }
  put.run('r15-control-history', 'history', 'history', 'completed', time - 256)
  db.exec('COMMIT')
  const liveRows = () => runtime.feed().items.filter(row => row.src === 'workbuddy' && row.status === 'running')
  try {
    await waitFor(() => liveRows().length === 255 && runtime.feed().coverage === undefined,
      '255 active roots plus one history row are complete')
  } catch {
    assert.fail(JSON.stringify({ count: liveRows().length, coverage: runtime.feed().coverage,
      diagnostics: runtime.diagnostics().find(row => row.src === 'workbuddy'), items: runtime.feed().items.length,
      accepted: accepted.slice(-2) }))
  }
  assert.equal(runtime.feed().items.filter(row => row.src === 'workbuddy' && row.status === 'done').length, 0,
    'unseen historical completion is not projected')
  assert.equal(runtime.feed().counts.running, 255)
  await runtime.revoke('workbuddy')
  discovered = await runtime.discover()
  assert.ok(discovered.some(row => row.src === 'workbuddy'))
})
