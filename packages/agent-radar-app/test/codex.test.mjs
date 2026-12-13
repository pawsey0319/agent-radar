import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { createRuntime } from '../src/runtime.js'
import { createStandaloneProjection } from '../../radar-core/src/standalone-projection.js'
import { createCodexAdapter } from '../src/providers/codex.js'
import { notifyChange } from '../src/providers/codex-consent.js'
import { codexRolloutIdentity, codexRolloutEvent } from '../../radar-core/src/parsers/codex-standalone.js'

const root = '10101010-0000-4000-8000-000000000001'
const child = '10101010-0000-4000-8000-000000000002'
const other = '10101010-0000-4000-8000-000000000003'
const turn = '20202020-0000-4000-8000-000000000001'
const metadata = (id, source) => ({ type: 'session_meta', payload: { id, source } })
const event = (type, ts, extra) => ({ type: 'event_msg', timestamp: new Date(ts).toISOString(), payload: { type, turn_id: turn, ...extra } })
const json = (...rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n'
const codex = (rows) => rows.find(({ src }) => src === 'codex')
async function until(fn) {
  for (let i = 0; i < 100; i++) { if (fn()) return; await delay(20) }
  assert.fail('Codex test did not observe expected events')
}
function fixture(t) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'radar-codex-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const state = join(dir, 'support'), home = join(dir, 'codex'), cfg = join(home, 'config.toml')
  const now = Date.now(), date = new Date(now)
  const rolls = join(home, 'sessions', `${date.getFullYear()}`, `${date.getMonth() + 1}`.padStart(2, '0'), `${date.getDate()}`.padStart(2, '0'))
  mkdirSync(rolls, { recursive: true })
  const opts = { appSupportDirectory: state, codexHome: home, pollMs: 30, inspectInstall: () => ({ installed: true, version: 'test-1', running: false }) }
  const events = []
  const runtime = createRuntime({ adapters: [createCodexAdapter(opts)], projection: {
    setSourceConnected() {}, snapshot: () => ({ ok: true, items: [] }), ingest: (record, flags) => events.push([record, flags]),
  } })
  t.after(() => runtime.stop())
  return { dir, state, home, cfg, now, rolls, runtime, events, opts }
}

async function connect(runtime, allow = true) {
  const { plan } = codex(await runtime.discover())
  return codex(await runtime.connect([{ src: 'codex', planId: plan.planId, allow }]))
}

test('isolated preview, decline, drift, chain, idempotence and exact revoke', async (t) => {
  const { dir, state, cfg, runtime } = fixture(t)
  const prior = '  notify = ["/usr/bin/printf", "%s|%s", "arg with $;[]"] # existing [private]\r\n[features]\r\n'
  writeFileSync(cfg, prior)
  const row = codex(await runtime.start())
  assert.equal(row.state, 'not-running')
  assert.doesNotMatch(JSON.stringify(row.plan), /\[private\]|printf/)
  assert.equal(readFileSync(cfg, 'utf8'), prior)
  assert.equal(existsSync(state), false)
  assert.equal((await connect(runtime, false)).authorized, false)
  writeFileSync(cfg, prior + '# changed\r\n')
  assert.equal(codex(await runtime.connect([{ src: 'codex', planId: row.plan.planId, allow: true }])).reason, 'CONFIG_DRIFT')
  assert.equal((await connect(runtime)).state, 'connected')
  const installed = readFileSync(cfg, 'utf8')
  const argv = JSON.parse(installed.split('\r\n').find((line) => line.startsWith('notify = ')).slice(9))
  const payload = '{"x":"$(false)"}'
  const result = spawnSync(argv[0], [...argv.slice(1), payload], { cwd: dir, encoding: 'utf8' })
  assert.equal(result.status, 0)
  assert.equal(result.stdout, `arg with $;[]|${payload}`)
  assert.equal((await connect(runtime)).state, 'connected')
  assert.equal(readFileSync(cfg, 'utf8'), installed)
  appendFileSync(cfg, '# unrelated\r\n')
  assert.equal((await runtime.revoke('codex')).revokePending, false)
  assert.equal(readFileSync(cfg, 'utf8'), prior + '# changed\r\n# unrelated\r\n')
  assert.equal(existsSync(join(state, 'codex-rollout.wake')), false)
  const afterStop = spawnSync(argv[0], [...argv.slice(1), payload], { encoding: 'utf8' })
  assert.equal(afterStop.stdout, result.stdout)
})

test('new config removed and symlink targets are never rewritten', async (t) => {
  const { dir, cfg, runtime } = fixture(t)
  await runtime.start()
  await connect(runtime)
  assert.ok(existsSync(cfg))
  await runtime.revoke('codex')
  assert.equal(existsSync(cfg), false)
  const outside = join(dir, 'outside')
  writeFileSync(outside, 'untouched')
  symlinkSync(outside, cfg)
  assert.equal(codex(await runtime.discover()).reason, 'CONFLICT')
  assert.equal(readFileSync(outside, 'utf8'), 'untouched')
})

test('unexpected edits to owned block remain pending, never silently restored', async (t) => {
  const { cfg, runtime } = fixture(t)
  writeFileSync(cfg, '# empty config\n')
  await runtime.start(); await connect(runtime)
  const foreign = readFileSync(cfg, 'utf8').replace('notify = ', 'notify =  ')
  writeFileSync(cfg, foreign)
  const result = await runtime.revoke('codex')
  assert.equal(result.reason, 'CONFLICT')
  assert.equal(result.revokePending, true)
  assert.equal(readFileSync(cfg, 'utf8'), foreign)
})

test('config rewrite rejects ambiguous TOML and restores missing final newline', () => {
  for (const config of ['notify = [\n"/bin/true"]', '"notify" = []', 'notify.foo = true', '[notify]\nvalue = 1', 'notice = """\n[table]\n"""']) {
    assert.throws(() => notifyChange(Buffer.from(config), '/wake', '/node'), { code: 'UNSUPPORTED' })
  }
  const stripped = notifyChange(Buffer.from('# existing'), '/wake', '/node').toString().split('\n').find((line) => line.startsWith('notify = '))
  assert.throws(() => notifyChange(Buffer.from(stripped), '/wake', '/node', true), { code: 'CONFLICT' })
  for (const config of ['# existing', 'notify = ["/bin/true"]', '\r\nnotify = ["/bin/true"]\r\n']) {
    const installed = notifyChange(Buffer.from(config), '/wake', '/node')
    assert.equal(notifyChange(installed, '/wake', '/node', true).toString(), config)
  }
})

test('isolated source replay distinguishes trusted roots, children and unknowns; revoke fences appends', async (t) => {
  const { rolls, now, runtime, events } = fixture(t)
  const r = join(rolls, 'rollout-root.jsonl'), c = join(rolls, 'rollout-child.jsonl'), o = join(rolls, 'rollout-orphan.jsonl')
  writeFileSync(r, json(metadata(root, 'vscode'), event('task_started', now - 1000)))
  writeFileSync(c, json(metadata(child, { subagent: { thread_spawn: { parent_thread_id: root } } }), event('task_started', now - 900)))
  writeFileSync(o, json(metadata(other, 'subagent'), event('task_started', now - 800)))
  await runtime.start(); assert.equal(events.length, 0)
  await connect(runtime)
  await until(() => events.length === 3)
  assert.deepEqual(events.map(([row, flags]) => [row.sessionId, row.root, row.parentId, flags.replay]), [
    [root, true, undefined, true], [child, undefined, root, true], [other, undefined, undefined, true],
  ])
  const terminal = json(event('task_complete', Date.now() + 20, { error: { message: 'private' } }))
  appendFileSync(r, terminal.slice(0, -1)); await delay(70)
  assert.equal(events.length, 3)
  appendFileSync(r, '\n')
  await until(() => events.length === 4)
  assert.equal(events[3][0].state, 'failed'); assert.equal(events[3][1].replay, false)
  assert.doesNotMatch(JSON.stringify(events), /private/)
  assert.deepEqual(codex(runtime.diagnostics()).actions, [])
  await runtime.revoke('codex'); appendFileSync(r, json(event('task_started', Date.now() + 30)))
  await delay(90); assert.equal(events.length, 4)
})

test('real Core projects one live parent and nested child, with silent history and explicit open-only', async (t) => {
  const { opts, rolls, now } = fixture(t)
  const projection = createStandaloneProjection()
  const notices = [], opened = []
  const runtime = createRuntime({ projection, onNotifications: (rows) => notices.push(...rows), adapters: [createCodexAdapter({
    ...opts, inspectInstall: () => ({ installed: true, version: 'test-1', app: '/Synthetic/Codex.app' }),
    openApp: (app) => opened.push(app),
  })] })
  t.after(() => runtime.stop())
  writeFileSync(join(rolls, 'rollout-historical.jsonl'), json(metadata(other, 'vscode'), event('task_started', now - 1000), event('task_complete', now - 900)))
  await runtime.start(); await connect(runtime)
  // Wait for the initial subscription read and then append only new known evidence.
  await delay(100)
  assert.equal(runtime.feed().items.length, 0)
  assert.equal(notices.length, 0)
  const time = Date.now()
  const r = join(rolls, 'rollout-root.jsonl')
  writeFileSync(r, json(metadata(root, 'vscode'), event('task_started', time)))
  writeFileSync(join(rolls, 'rollout-child.jsonl'), json(metadata(child, { subagent: { thread_spawn: { parent_thread_id: root } } }), event('task_started', time + 1)))
  await until(() => runtime.feed().items[0]?.children?.length === 1)
  assert.equal(runtime.feed().counts.running, 1)
  assert.deepEqual(runtime.feed().items[0].actions, ['open'])
  await assert.rejects(runtime.invoke('codex', 'resume', root), { code: 'ACTION_UNAVAILABLE' })
  await assert.rejects(runtime.invoke('codex', 'open', child), { code: 'ACTION_UNAVAILABLE' })
  await runtime.invoke('codex', 'open', root)
  assert.deepEqual(opened, ['/Synthetic/Codex.app'])
  const finish = json(event('task_complete', time + 10))
  appendFileSync(r, finish + finish)
  await until(() => runtime.feed().items[0]?.status === 'done')
  assert.equal(notices.length, 1)
  assert.equal(runtime.feed().counts.running, 0)
})

test('normalization ignores incidental tool events, untimed events and unproven failures', () => {
  const identity = codexRolloutIdentity(metadata(root, 'exec'))
  const delegated = metadata(child, { subagent: { thread_spawn: { parent_thread_id: root } } })
  delegated.payload.session_id = root // Real 0.174 child envelope; thread ID is not session_id.
  assert.deepEqual(codexRolloutIdentity(delegated), { sessionId: child, parentId: root })
  for (const type of ['item_completed', 'shutdown_complete', 'error', 'approval_request']) assert.equal(codexRolloutEvent(event(type, Date.now()), identity), null)
  assert.equal(codexRolloutEvent({ ...event('task_complete', Date.now()), timestamp: 'bad' }, identity), null)
  assert.equal(codexRolloutEvent(event('turn_aborted', Date.now()), identity).state, 'canceled')
  assert.equal(codexRolloutEvent(event('task_complete', Date.now()), identity).state, 'done')
})
