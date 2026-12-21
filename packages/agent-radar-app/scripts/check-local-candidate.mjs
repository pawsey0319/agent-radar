import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { lstat, mkdir, readFile, appendFile, symlink, writeFile, chmod, rename } from 'node:fs/promises'
import { once } from 'node:events'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { checkSelection } from './check-local-selection.mjs'

const root = process.argv[2]
assert.match(root ?? '', /^\/private\/tmp\/agent-radar-local\.[\w]+$/)
const resources = join(root, 'Agent Radar - LOCAL UNSIGNED.app', 'Contents', 'Resources')
const node = join(resources, 'node/bin/node')
const worker = join(resources, 'runtime/worker.js')
const harness = fileURLToPath(new URL('./local-candidate-fixture.mjs', import.meta.url))
const appSupport = join(root, 'fixture-support')
const home = join(root, 'fixture-home')
const env = { HOME: home, TMPDIR: root, LANG: 'C', PATH: '/usr/bin:/bin' }
const audit = join(root, 'audits/acct/00000000/session/audit.jsonl')
const wb = join(root, 'workbuddy')
const socket = join(appSupport, 'claude-code.v1.sock')
const expected = ['claude-code', 'codex', 'claude-desktop', 'workbuddy', 'dumate', 'dsh']
const children = new Set()

function timeout(promise, label, ms = 4500) {
  let timer
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Error(label)), ms) })])
    .finally(() => clearTimeout(timer))
}
function processOf(path, args, input, childEnv = env) {
  const child = spawn(path, args, { env: childEnv, cwd: root, stdio: ['pipe', 'pipe', 'pipe'] })
  children.add(child)
  child.stdin.on('error', () => {})
  let err = ''
  child.stderr.on('data', b => { err += b })
  const transcript = [], pushes = [], pending = new Map()
  const out = createInterface({ input: child.stdout })
  let sequence = 0
  out.on('line', line => {
    transcript.push(line)
    try {
      const msg = JSON.parse(line)
      if (msg.event) pushes.push(msg)
      else pending.get(msg.id)?.(msg)
    } catch {}
  })
  const exit = once(child, 'close').then(state => {
    children.delete(child)
    for (const finish of pending.values()) finish({ ok: false, code: 'EXIT' })
    return state
  })
  if (input !== undefined) child.stdin.end(input)
  async function rpc(method, params) {
    const id = ++sequence
    const response = await timeout(new Promise(resolve => {
      pending.set(id, resolve)
      child.stdin.write(JSON.stringify({ id, method, params }) + '\n')
    }), `RPC timed out: ${method}`).finally(() => pending.delete(id))
    assert.equal(response.ok, true, `${method}: ${JSON.stringify(response)} (${err})`)
    return response.result
  }
  return { child, exit, rpc, pushes, readError: () => err, output: () => transcript, stop: async () => {
    assert.deepEqual(await rpc('stop'), { stopped: true })
    assert.deepEqual(await timeout(exit, 'worker stop did not exit'), [0, null])
  } }
}
const start = (mode = 'refresh') => processOf(node, [harness, resources, root, mode])
// The checked bytes keep real source factories; the verification subprocess cannot
// read installed app bundles, execute globally installed CLIs, or contact any listener.
const noHosts = '(version 1) (allow default) (deny network*) ' +
  '(deny file-read* (subpath "/Applications") (subpath "/opt/homebrew") (subpath "/usr/local")) ' +
  '(deny process-exec (subpath "/Applications") (subpath "/opt/homebrew") (subpath "/usr/local"))'
const packaged = (support, input) => processOf('/usr/bin/sandbox-exec', ['-p', noHosts, node, worker, '--app-support', support], input)
const diagnosticsFor = async (p) => {
  const rows = await p.rpc('discover')
  assert.deepEqual(rows.map(r => r.src), expected)
  assert.ok(rows.every(r => r.reason !== 'NO_ADAPTER'))
  return rows
}
const selection = (rows, src) => ({ src, allow: true, planId: rows.find(r => r.src === src)?.plan?.planId })
const feeds = p => p.pushes.filter(({ event }) => event === 'feed').map(({ data }) => data)
const notices = p => p.pushes.filter(({ event }) => event === 'notifications').flatMap(({ data }) => data)
const item = (feed, src) => feed.items.find(it => it.src === src)
async function eventually(fn, message) {
  for (let i = 0; i < 160; i++) { const found = fn(); if (found) return found; await delay(25) }
  assert.fail(message)
}
const desktopActivity = () => appendFile(audit, JSON.stringify({ _audit_timestamp: new Date().toISOString(), session_id: 'desk',
  type: 'system', subtype: 'status', status: 'requesting', uuid: randomUUID() }) + '\n')

try {
  await mkdir(home, { mode: 0o700 })
  await mkdir(wb, { mode: 0o700 })
  await mkdir(join(audit, '..'), { recursive: true, mode: 0o700 })
  await writeFile(join(root, 'fake-claude'), '#!/bin/sh\nprintf "2.1.332 (Claude Code)\\n"\n', { mode: 0o700 })
  // Exact bundle entry without consent: does not subscribe to sources or contact DSH.
  const plain = packaged(join(root, 'packaged-no-consents'))
  const plainRows = await diagnosticsFor(plain)
  assert.ok(plainRows.every(r => r.state !== 'connected'))
  assert.equal((await plain.rpc('feed')).code, 'NO_CONNECTED_SOURCE')
  await plain.stop()
  console.log(`PASS packaged private worker entry starts with zero consents; registered=${plainRows.map(r => r.src).join(',')}`)

  const p = start()
  const rows = await diagnosticsFor(p)
  assert.equal(rows.find(r => r.src === 'dsh').reason, 'NOT_INSTALLED')
  const selected = ['claude-code', 'claude-desktop', 'workbuddy']
  const result = await p.rpc('connect', { selections: selected.map(src => selection(rows, src)) })
  for (const src of selected) assert.equal(result.find(r => r.src === src).state, 'connected')
  assert.equal((await lstat(appSupport)).mode & 0o777, 0o700)
  assert.equal((await lstat(socket)).mode & 0o777, 0o600)
  assert.equal((await lstat(join(appSupport, '.radar-worker.v1.lock'))).mode & 0o777, 0o600)
  console.log('PASS missing DSH simulated with refusing probes; still connects the other isolated providers')

  const confusable = join(root, 'lock-alias-support')
  await mkdir(confusable, { mode: 0o700 })
  await symlink(join(appSupport, '.radar-worker.v1.lock'), join(confusable, '.radar-worker.v1.lock'))
  for (const [path, code] of [[appSupport, 'CONFLICT'], [join(root, 'alias-support'), 'STORAGE_ERROR'],
    [join(root, 'open-support'), 'STORAGE_ERROR'], [confusable, 'STORAGE_ERROR']]) {
    if (path === join(root, 'alias-support')) await symlink(appSupport, path)
    if (path.endsWith('open-support')) { await mkdir(path); await chmod(path, 0o755) }
    const denied = packaged(path, '')
    assert.deepEqual(await timeout(denied.exit, 'guard child never exited'), [1, null])
    assert.match(denied.readError(), new RegExp(`^Radar worker startup: ${code}\\n$`))
    assert.deepEqual(denied.output(), [])
  }
  console.log('PASS duplicate writer, redirected support/lock, and public support are rejected before any pipe output')

  // Observe real provider push; never request feed or send a new event while waiting for stale.
  const begin = feeds(p).length
  await desktopActivity()
  await eventually(() => feeds(p).slice(begin).find(f => item(f, 'claude-desktop')?.status === 'running'), 'first Desktop push missing')
  const stale = await eventually(() => feeds(p).slice(begin).find(f => item(f, 'claude-desktop')?.status === 'stale'), 'automatic stale push missing')
  assert.equal(stale.counts.running, 0)
  assert.equal(stale.counts.failed, 0)
  assert.deepEqual(notices(p), [])
  const count = feeds(p).length
  await delay(550)
  assert.equal(feeds(p).length, count, 'unchanged timer snapshots are not pushed')
  await desktopActivity()
  await eventually(() => feeds(p).slice(count).find(f => item(f, 'claude-desktop')?.status === 'running'), 'fresh Desktop activity did not recover')
  console.log('PASS automatic push running → stale, zeros counts/no false failure/no notice, unchanged omitted, fresh activity recovers')

  const session = randomUUID()
  const settings = JSON.parse(await readFile(join(home, '.claude/settings.json'), 'utf8'))
  async function hook(event) {
    const command = settings.hooks[event].flatMap(x => x.hooks).find(x => x.command.includes('agent-radar:claude-code:v1')).command
    assert.ok(command.includes(node) && command.includes(join(resources,'runtime/src/providers/claude-code-hook.js')))
    const stdin = JSON.stringify({ hook_event_name: event, session_id: session, prompt_id: 'local-candidate-fixture',
      transcript_path: join(home, `.claude/projects/fixture/${session}.jsonl`) })
    const child = processOf('/bin/sh', ['-c', command], stdin, { ...env, CLAUDE_CODE_ENTRYPOINT: 'cli' })
    assert.deepEqual(await timeout(child.exit, 'hook stalled'), [0, null])
  }
  await hook('UserPromptSubmit')
  await eventually(() => feeds(p).find(f => item(f, 'claude-code')?.status === 'running'), 'bundle hook never reached projection')
  await hook('Stop')
  await eventually(() => notices(p).find(n => n.src === 'claude-code'), 'explicit terminal never produced notice')
  assert.equal(notices(p).length, 1)
  assert.equal((await lstat(join(appSupport, 'notifications.v1.json'))).mode & 0o777, 0o600)
  console.log('PASS staged absolute Node + real Hook → private 0600 socket → worker → shared feed + exactly one fixture notice')

  const d = new Date(), z = n => String(n).padStart(2, '0')
  await appendFile(join(wb, `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}.jsonl`), JSON.stringify({
    category: 'file-safety', eventType: 'file-safety.needs-approval', decision: 'info', timestamp: Date.now(),
    sessionId: 'no-root-evidence', toolCallId: 'local-request',
  }) + '\n')
  await eventually(() => notices(p).some(n => n.src === 'workbuddy'), 'missing explicit WorkBuddy approval')
  const pendingFeed = await p.rpc('feed')
  assert.equal(item(pendingFeed, 'workbuddy')?.kind, 'approval')
  assert.equal(pendingFeed.counts.approvals, 1)
  assert.equal(pendingFeed.items.some(it => it.src === 'workbuddy' && it.status === 'running'), false)
  await appendFile(join(wb, `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}.jsonl`), JSON.stringify({
    category: 'file-safety', eventType: 'file-safety.approved', decision: 'approved', timestamp: Date.now(),
    sessionId: 'no-root-evidence', toolCallId: 'local-request',
  }) + '\n')
  await eventually(() => !item(feeds(p).at(-1), 'workbuddy'), 'approval not withdrawn')
  assert.equal(notices(p).length, 2)
  await p.stop()
  await assert.rejects(lstat(socket), { code: 'ENOENT' })
  const restarted = start()
  await diagnosticsFor(restarted)
  restarted.child.kill('SIGTERM')
  assert.deepEqual(await timeout(restarted.exit, 'SIGTERM not graceful'), [0, null])
  await assert.rejects(lstat(socket), { code: 'ENOENT' })
  const interrupted = start()
  await diagnosticsFor(interrupted)
  interrupted.child.kill('SIGKILL')
  assert.deepEqual(await timeout(interrupted.exit, 'SIGKILL did not exit'), [null, 'SIGKILL'])
  const resumed = start()
  await diagnosticsFor(resumed)
  resumed.child.stdin.end()
  assert.deepEqual(await timeout(resumed.exit, 'EOF not graceful'), [0, null])
  await assert.rejects(lstat(socket), { code: 'ENOENT' })
  console.log('PASS WorkBuddy pending → cleared, one approval, no inferred root; process lock releases after stop/SIGTERM/crash/EOF; socket cleans on orderly exit')

  const legacy = start('legacy')
  const legacyRows = await diagnosticsFor(legacy)
  await legacy.rpc('connect', { selections: [selection(legacyRows, 'claude-desktop')] })
  await desktopActivity()
  await eventually(() => feeds(legacy).find(f => item(f, 'claude-desktop')?.status === 'running'), 'legacy push missing')
  await delay(1300)
  assert.equal(feeds(legacy).some(f => item(f, 'claude-desktop')?.status === 'stale'), false)
  assert.equal(item(await legacy.rpc('feed'), 'claude-desktop')?.status, 'stale')
  await legacy.stop()
  console.log('PASS omitted refresh option unchanged: no timer push, explicit feed observes stale')

  // The published plugin commits the ledger before the complete snapshot.
  // Use two identically titled roots, with only one carrying a verified finish.
  const dir = join(root, 'fixture-hosts/51300'), url = 'http://127.0.0.1:51300'
  await mkdir(dir, { recursive: true, mode: 0o700 })
  async function publish(name, body) {
    const temp = join(dir, randomUUID())
    await writeFile(temp, JSON.stringify(body), { flag: 'wx', mode: 0o600 })
    await rename(temp, join(dir, name))
  }
  await publish('radar-url.json', { port: 51300, host: '51300', url: url + '/x-radar/radar', updatedAt: Date.now(), standaloneFeed: 'active-roots-v1' })
  const a = randomUUID(), b = randomUUID()
  const activity = (roots, ts) => publish('active-roots-v1.json', { ok: true, eventModel: '1.0.0', generatedAt: new Date(ts).toISOString(),
    dsh: { port: 51300, url }, sources: { sessions: 'sessionController' }, items: roots.map(raw => ({ id: createHash('sha256').update(raw).digest('hex'),
      kind: 'session', agent: 'dsh', title: '同名任务', status: 'running', runningBy: 'turn' })) })
  await activity([a, b], Date.now())
  const linked = start('dsh')
  const base = await diagnosticsFor(linked)
  const initial = await linked.rpc('connect', { selections: [selection(base, 'dsh')] })
  assert.equal(initial.find(r => r.src === 'dsh').completionEnabled, false)
  const first = feeds(linked).find(f => f.ok)
  assert.equal(first.counts.running, 2)
  assert.equal(notices(linked).length, 0)
  const plan = await linked.rpc('dshCompletionPreview')
  assert.deepEqual(plan.reads, [join(dir, 'radar-sessions.json')])
  const enabled = await linked.rpc('connect', { selections: [{ src: 'dsh', planId: plan.planId, allow: true }] })
  assert.equal(enabled.find(r => r.src === 'dsh').completionEnabled, true)
  const end = Date.now(), finished = { [a]: end }
  await publish('radar-sessions.json', { running: { [b]: end }, finished, finishedAt: finished })
  await activity([b], end)
  await eventually(() => notices(linked).length, 'missing verified DSH finish')
  const middle = await linked.rpc('feed')
  assert.equal(middle.counts.running, 1)
  assert.equal(middle.counts.doneUnread, 1)
  assert.equal(notices(linked)[0].target.id, middle.items.find(r => r.status === 'done').id)
  assert.equal(notices(linked)[0].completion.finishedAt, end)
  await activity([], end + 1)
  await eventually(() => feeds(linked).at(-1).counts.running === 0, 'unconfirmed withdrawal still counted')
  assert.equal(notices(linked).length, 1)
  assert.ok(linked.output().every(line => !line.includes(a) && !line.includes(b)))
  await linked.stop()
  const cold = start('dsh')
  assert.equal((await diagnosticsFor(cold)).find(r => r.src === 'dsh').completionEnabled, true)
  assert.deepEqual((await cold.rpc('feed')).items, [])
  assert.deepEqual(notices(cold), [])
  assert.equal((await cold.rpc('revoke', { src: 'dsh' })).authorized, false)
  await cold.stop()
  console.log('PASS packaged DSH staged publisher: 2→1→0, opt-in, exactly one matched notice, no replay on restart, revoke')
  await checkSelection({ root, dir, start, diagnosticsFor, selection, feeds, notices, publish, activity, eventually })
} finally {
  for (const child of children) child.kill('SIGKILL')
}
