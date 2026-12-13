import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { appendFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createStandaloneDesktopAudit, desktopSessionId } from '../../radar-core/src/standalone-claude-desktop.js'
import { createClaudeDesktopAdapter } from '../src/providers/claude-desktop.js'

const epoch = 1_800_000_000_000
const row = (ms, fields) => ({ _audit_timestamp: new Date(epoch + ms).toISOString(), session_id: 'no-CLI-alias', ...fields })
const req = (ms, fields) => row(ms, { type: 'system', subtype: 'status', status: 'requesting', ...fields })
const result = (ms, fields) => row(ms, { type: 'result', subtype: 'success', ...fields })
const asLines = (...rows) => rows.map(x => JSON.stringify(x) + '\n').join('')
const src = 'claude-desktop'

async function isolated(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'radar-desktop-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

async function eventual(read, predicate) {
  for (let i = 0; i < 100; i++) {
    const value = await read()
    if (predicate(value)) return value
    await delay(15)
  }
  assert.fail('Expected isolated Desktop observation did not arrive')
}

test('Desktop facts distinguish actual terminals, matched wait clear, new turns and orphan/child noise', () => {
  const parse = createStandaloneDesktopAudit('desktop:fixture')
  const ingest = (raw) => parse(raw, epoch + 10_000)
  const wait = (subtype, uuid, extra = {}) => row(21, { type: 'system', subtype, uuid, tool_name: 'AskUserQuestion', ...extra })
  assert.equal(ingest(null), null)
  assert.equal(ingest(req(0, { tool_use_id: 'child' })), null)
  assert.equal(ingest(req(0)).state, 'running')
  assert.equal(ingest(result(10, { parent_session_id: 'child', is_error: true })), null)
  assert.equal(ingest(result(11, {})), null)
  assert.equal(ingest(row(12, { type: 'system', subtype: 'task_notification', status: 'failed', task_id: 'child' })), null)
  assert.equal(ingest(wait('permission_request', 'q1', { tool_input: { questions: ['not exported'] } })).state, 'needs-answer')
  assert.equal(ingest(wait('permission_response', 'q2', { granted: true })), null)
  const cleared = ingest(wait('permission_response', 'q1', { granted: true }))
  assert.deepEqual([cleared.kind, cleared.state, cleared.requestId], ['wait-cleared', 'unknown', 'q1'])
  assert.equal(ingest(result(22, { is_error: true, result: 'not exported' })).state, 'failed')
  assert.equal(ingest(req(21)), null)
  assert.equal(ingest(req(200_000)), null)
  assert.equal(ingest(req(23)).kind, 'session')
  ingest(row(24, { type: 'user', uuid: 'tool-result', message: { content: [{ type: 'tool_result' }] } }))
  assert.equal(ingest(req(25)).kind, 'session')
  ingest(row(26, { type: 'user', uuid: 'new-prompt', message: { content: [{ type: 'text', text: 'not exported' }] } }))
  const next = ingest(req(27))
  assert.deepEqual([next.kind, next.state, next.epochId], ['turn-start', 'running', 'new-prompt'])
  assert.doesNotMatch(JSON.stringify(next), /not exported|no-CLI-alias/)
  assert.equal(ingest(result(28, { is_error: false })).state, 'done')
})

test('Desktop preview and apply are fail-closed for symlink roots, unapproved plans and writes', async (t) => {
  const root = await isolated(t)
  const signal = new AbortController().signal
  const target = join(root, 'unapproved')
  const auditRoot = join(root, 'audits')
  await mkdir(target)
  await symlink(target, auditRoot)
  const adapter = createClaudeDesktopAdapter({ auditRoot, probe: async () => ({ installed: true }) })
  await assert.rejects(adapter.plan({ signal }), { code: 'PERMISSION_DENIED' })
  assert.throws(() => adapter.apply({ planId: '1' }, { src, allow: false, planId: '1' }, { signal }), { code: 'NOT_AUTHORIZED' })
  await assert.rejects(adapter.invoke('open', 'unknown-session', { signal }), { code: 'ACTION_UNAVAILABLE' })
})

test('Desktop NDJSON → real standalone Core → private worker pipe: L2 identity, status, silence, app-only jump, revoke', { timeout: 10000 }, async (t) => {
  const root = await isolated(t)
  const audit = (account, sid) => join(root, 'audits', account, '00000000', sid, 'audit.jsonl')
  const names = ['one', 'two', 'three', 'four']
  const accounts = ['first', 'first', 'second', 'second']
  const refs = names.map((name, index) => desktopSessionId(accounts[index], name))
  const files = names.map((name, index) => audit(accounts[index], name))
  const history = audit('first', 'historical')
  await mkdir(dirname(history), { recursive: true })
  const historyBytes = asLines(req(-200), result(-100, { is_error: false }))
  await writeFile(history, historyBytes)
  const outside = join(root, 'outside-audit')
  const outsideBytes = asLines(req(3000, { uuid: 'outside' }))
  await writeFile(outside, outsideBytes)
  const linked = audit('first', 'linked')
  await mkdir(dirname(linked), { recursive: true })
  await symlink(outside, linked)
  const linkedBucket = join(root, 'audits', 'unapproved-account', '00000000')
  await mkdir(dirname(linkedBucket), { recursive: true })
  await symlink(dirname(dirname(files[0])), linkedBucket)

  const child = fork(fileURLToPath(new URL('./fixtures/claude-desktop-pipe.mjs', import.meta.url)), [root, ...refs], {
    env: {}, stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
  })
  const exited = once(child, 'exit')
  t.after(async () => { if (child.exitCode === null) child.kill(); await exited })
  const replies = new Map(), notices = []
  let serial = 0
  const lines = createInterface({ input: child.stdout })
  lines.on('line', (line) => {
    const message = JSON.parse(line)
    if (message.event === 'notifications') notices.push(...message.data)
    if (replies.has(message.id)) { replies.get(message.id)(message); replies.delete(message.id) }
  })
  const ask = (method, params) => new Promise(resolve => {
    const id = ++serial
    replies.set(id, resolve)
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n')
  })
  const bump = async (fields) => { const ack = once(child, 'message'); child.send(fields); await ack }
  const feed = async () => (await ask('feed')).result
  const status = async (id = src) => (await ask('diagnostics')).result.find(r => r.src === id)
  const desktop = view => view.items.filter(x => x.src === src)
  const selection = (row, allow = true) => ({ src: row.src, planId: row.plan.planId, allow })
  const invoke = (action, ref) => ask('invoke', { src, action, ref })
  const { result: discovered } = await ask('discover')
  const selectDesktop = selection(discovered.find(x => x.src === src))
  const selectCli = selection(discovered.find(x => x.src === 'claude-code'))
  assert.equal((await status()).state, 'not-running')
  assert.deepEqual((await status()).plan.reads, [join(root, 'audits')])
  assert.deepEqual((await status()).plan.writes, [])
  assert.deepEqual(await readdir(join(root, 'app-support')).catch(() => []), [])
  await ask('connect', { selections: [{ ...selectDesktop, allow: false }] })
  assert.equal((await status()).authorized, false)
  assert.equal((await invoke('open', refs[0])).code, 'NOT_CONNECTED')
  await bump({ running: true })
  assert.equal((await ask('connect', { selections: [selectDesktop, selectDesktop] })).code, 'INVALID_REQUEST')
  await ask('connect', { selections: [selectDesktop, selectCli] })
  assert.equal((await status()).state, 'connected')
  assert.deepEqual((await status()).actions, ['open'])
  assert.equal((await status('dsh')).reason, 'NO_ADAPTER')
  assert.equal(desktop(await feed()).length, 0)
  assert.equal((await feed()).counts.running, 4)
  assert.deepEqual(notices, [])
  await ask('connect', { selections: [selectDesktop] })

  await bump({ clock: epoch + 1000 })
  await Promise.all(files.map(async (file, i) => {
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, asLines(req(1000, { uuid: names[i] })))
  }))
  await bump({ clock: epoch + 1001 })
  const concurrent = await eventual(feed, v => v.counts.running === 8)
  assert.equal(concurrent.items.length, 8)
  assert.equal(new Set(concurrent.items.map(r => r.id)).size, 8)
  assert.equal(new Set(concurrent.items.map(r => r.title)).size, 1)
  assert.equal(new Set(concurrent.items.map(r => r.ref)).size, 4)
  assert.equal((await invoke('open', 'cli-or-arbitrary-ref')).code, 'ACTION_UNAVAILABLE')
  for (const action of ['resume', 'dispatch', 'answer', 'approve']) {
    assert.equal((await invoke(action, refs[0])).code, 'ACTION_UNAVAILABLE')
  }
  assert.deepEqual((await invoke('open', refs[0])).result, { invoked: true })
  assert.equal(await readFile(join(root, 'launcher-spy'), 'utf8'), 'open Claude.app\n')

  await bump({ clock: epoch + 2000 })
  const wait = row(2000, { type: 'system', subtype: 'permission_request', uuid: 'q1', tool_name: 'AskUserQuestion',
    tool_input: { questions: [{ question: 'fixture-private-正文' }] } })
  const bytes = Buffer.from(asLines(wait))
  const split = bytes.indexOf(Buffer.from('正文')) + 1
  await appendFile(files[0], bytes.subarray(0, split))
  await delay(45)
  assert.equal(desktop(await feed()).find(x => x.ref === refs[0]).status, 'running')
  await appendFile(files[0], bytes.subarray(split))
  await appendFile(files[0], bytes) // Duplicate vendor observation must not notify twice.
  const waiting = await eventual(feed, v => v.counts.questions === 1)
  assert.equal(waiting.counts.running, 7)
  assert.equal(waiting.items.find(x => x.src === 'claude-code' && x.ref === refs[0]).status, 'running')
  assert.doesNotMatch(JSON.stringify(waiting), /fixture-private|no-CLI-alias/)
  await eventual(() => notices, v => v.length === 1)
  assert.equal(notices[0].src, src)

  await bump({ clock: epoch + 3010 })
  await appendFile(files[0], asLines(row(3000, { type: 'system', subtype: 'permission_response', uuid: 'q1', granted: true })))
  await eventual(feed, v => desktop(v).find(x => x.ref === refs[0])?.status === 'unknown')
  await appendFile(files[1], asLines(result(3100, { parent_session_id: 'child', is_error: true }), result(3100, {})))
  await appendFile(files[2], asLines(result(3100, { is_error: false, result: 'fixture-private completion' })))
  await appendFile(files[3], asLines(result(3100, { is_error: true, result: 'fixture-private failure' })))
  const terminals = await eventual(feed, v => desktop(v).filter(r => ['done', 'failed'].includes(r.status)).length === 2)
  assert.equal(terminals.items.find(r => r.src === src && r.ref === refs[1]).status, 'running')
  assert.equal(terminals.items.find(r => r.src === src && r.ref === refs[2]).status, 'done')
  assert.equal(terminals.items.find(r => r.src === src && r.ref === refs[3]).status, 'failed')
  assert.doesNotMatch(JSON.stringify(terminals), /fixture-private/)
  await eventual(() => notices, v => v.length === 3)

  await bump({ clock: epoch + 10 * 60_000 + 1500 })
  assert.equal(desktop(await feed()).find(x => x.ref === refs[1]).status, 'running')
  await bump({ clock: epoch + 30 * 60_000 + 2000 })
  const elapsed = await feed()
  assert.equal(desktop(elapsed).find(x => x.ref === refs[1]).status, 'stale')
  assert.equal(elapsed.counts.failed, 1) // Only the explicitly failed result.
  assert.equal((await invoke('open', refs[1])).code, 'ACTION_UNAVAILABLE')
  assert.equal(notices.length, 3)

  await bump({ running: false, clock: epoch + 30 * 60_000 + 3000 })
  // The deterministic probe clock is advanced once per scan.
  for (let i = 1; i <= 4; i++) { await bump({ clock: epoch + 30 * 60_000 + 3000 + i }); await delay(25) }
  await eventual(status, v => v.reason === 'OFFLINE')
  assert.equal((await invoke('open', refs[3])).code, 'NOT_CONNECTED')
  await bump({ running: true, clock: epoch + 30 * 60_000 + 4000 })
  await ask('discover')
  assert.equal((await status()).authorized, true)
  assert.equal((await status()).state, 'connected')
  await delay(60)
  assert.equal(notices.length, 3)
  assert.equal((await ask('revoke', { src })).result.authorized, false)
  assert.equal((await invoke('open', refs[1])).code, 'NOT_CONNECTED')
  await appendFile(files[1], asLines(req(30 * 60_000 + 5000)))
  await delay(35)
  assert.equal(desktop(await feed()).some(x => x.status === 'running'), false)
  assert.equal(await readFile(outside, 'utf8'), outsideBytes)
  assert.equal(await readFile(history, 'utf8'), historyBytes)
  assert.equal(await readFile(join(root, 'launcher-spy'), 'utf8'), 'open Claude.app\n')
  assert.deepEqual((await ask('stop')).result, { stopped: true })
  child.disconnect()
  assert.deepEqual(await exited, [0, null])
})
