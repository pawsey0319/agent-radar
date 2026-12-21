import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { createRuntime, memoryConsentStore } from '../src/runtime.js'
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

test('moved Codex adapter polls without changing the recorded notify chain, then restores it exactly', async (t) => {
  const { cfg, opts, rolls } = fixture(t)
  const prior = 'notify = ["/usr/bin/true", "prior"] # custom\r\n[features]\r\n'
  writeFileSync(cfg, prior)
  const store = memoryConsentStore()
  const installed = join(homedir(), 'Applications/Agent Radar.app/Contents/Resources/node/bin/node')
  const rebuilt = '/private/tmp/agent-radar-local.Zm82kWvZ/Agent Radar - LOCAL UNSIGNED.app/Contents/Resources/node/bin/node'
  const events = []
  const boot = (bundledNode) => {
    const runtime = createRuntime({ store, adapters: [createCodexAdapter({ ...opts, bundledNode })],
      projection: { setSourceConnected() {}, snapshot: () => ({}), ingest: event => events.push(event) } })
    t.after(() => runtime.stop())
    return runtime
  }
  const first = boot(installed)
  await first.start(); assert.equal((await connect(first)).state, 'connected'); await first.stop()
  const owned = readFileSync(cfg, 'utf8')
  const next = boot(rebuilt)
  const row = codex(await next.start())
  assert.equal(row.state, 'connected'); assert.deepEqual(row.plan.writes, [])
  assert.equal(readFileSync(cfg, 'utf8'), owned)
  writeFileSync(join(rolls, 'rollout-moved.jsonl'), json(metadata(root, 'exec'), event('task_started', Date.now())))
  await until(() => events.length === 1)
  assert.equal(events[0].sessionId, root)
  await next.stop()
  const adapter = createCodexAdapter({ ...opts, bundledNode: rebuilt })
  const ctx = { signal: new AbortController().signal, owned: store.load().codex.contribs }
  for (const foreign of [[], [{ ...ctx.owned[0], marker: 'agent-radar:foreign' }], [{ ...ctx.owned[0], path: '/other' }]]) {
    assert.throws(() => adapter.plan({ ...ctx, owned: foreign }), { code: 'CONFLICT' })
  }
  for (const altered of [owned.replace(installed, '/opt/Agent Radar.app/Contents/Resources/node/bin/node'),
    owned.replace('codex-rollout.wake', 'other.wake'), owned.replace('touch -c', 'touch'),
    owned.replace('\r\nnotify = ', '\r\nnotify =  '), owned.replace('"prior"', '"edit"')]) {
    writeFileSync(cfg, altered)
    assert.throws(() => adapter.plan(ctx), { code: 'CONFLICT' })
    assert.throws(() => adapter.revoke(ctx.owned, ctx), { code: 'CONFLICT' })
    assert.equal(readFileSync(cfg, 'utf8'), altered)
  }
  writeFileSync(cfg, owned + '# user edit\r\n')
  const last = boot(rebuilt)
  assert.equal(codex(await last.start()).state, 'connected')
  assert.equal((await last.revoke('codex')).revokePending, false)
  assert.equal(readFileSync(cfg, 'utf8'), prior + '# user edit\r\n')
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

test('wrapped Codex notify requires a new read-only grant, polls recent appends in old threads, and never edits the wrapper', async (t) => {
  const { opts, cfg, home, state, rolls } = fixture(t)
  const store = memoryConsentStore(), notices = []
  const installed = join(homedir(), 'Applications/Agent Radar.app/Contents/Resources/node/bin/node')
  const boot = (bundledNode = process.execPath) => {
    const rt = createRuntime({ store, adapters: [createCodexAdapter({ ...opts, bundledNode })],
      projection: createStandaloneProjection(), onNotifications: batch => notices.push(...batch) })
    t.after(() => rt.stop())
    return rt
  }
  const prior = 'notify = ["private-command", "private-argv"] # preserve\n[settings]\n'
  writeFileSync(cfg, prior)
  const first = boot(installed)
  await first.start(); assert.equal((await connect(first)).state, 'connected'); await first.stop()
  const owned = store.load().codex.contribs
  const plain = readFileSync(cfg, 'utf8')
  const original = readFileSync(cfg, 'utf8').split('\n')
  const [command] = original.splice(2, 1)
  const nested = command.slice('notify = '.length)
  const wrap = (...args) => [...original.slice(0, 3), 'another_setting = true',
    `notify = ${JSON.stringify(['private-wrapper', ...args])}`, ...original.slice(3)].join('\n')
  const wrapped = wrap(nested), adapter = createCodexAdapter(opts)
  const ctx = { signal: new AbortController().signal, owned }
  for (const bad of [wrap(nested, nested), wrap('prefix' + nested), wrap(nested.replace('touch -c', 'touch')),
    wrap(nested.replace('private-argv', 'not-mine')), wrap(nested.replace(installed, '/other/node')),
    wrap(nested.replace('codex-rollout.wake', 'other.wake')), wrapped.replace('another_setting', 'notify')]) {
    writeFileSync(cfg, bad)
    assert.throws(() => adapter.plan(ctx), { code: 'CONFLICT' })
    assert.equal(readFileSync(cfg, 'utf8'), bad)
  }
  writeFileSync(cfg, wrapped)
  for (const wrong of [[], [{ ...owned[0], path: '/elsewhere' }]]) {
    assert.throws(() => adapter.plan({ ...ctx, owned: wrong }), { code: 'CONFLICT' })
  }
  const runtime = boot()
  const preview = codex(await runtime.start())
  assert.equal(preview.reason, 'NOT_AUTHORIZED')
  assert.deepEqual(preview.plan.writes, [])
  assert.match(preview.plan.risks[0], /^Codex read-only polling:/u)
  assert.doesNotMatch(JSON.stringify(preview), /private-|another_setting/u)
  const attach = approvedPlan => adapter.subscribe(undefined, () => true, { ...ctx, approvedPlan, detection: opts.inspectInstall() })
  await assert.rejects(attach(undefined), { code: 'NOT_AUTHORIZED' })
  await assert.rejects(attach({ ...preview.plan, planId: 'different' }), { code: 'NOT_AUTHORIZED' })
  writeFileSync(cfg, plain)
  await assert.rejects(attach(preview.plan), { code: 'NOT_AUTHORIZED' })
  writeFileSync(cfg, wrapped)
  assert.equal((await connect(runtime, false)).reason, 'NOT_AUTHORIZED')
  const wake = join(state, 'codex-rollout.wake')
  assert.equal(existsSync(wake), false)
  const oldFile = (days, name) => {
    const date = new Date(); date.setDate(date.getDate() - days)
    const dir = join(home, 'sessions', `${date.getFullYear()}`, `${date.getMonth() + 1}`.padStart(2, '0'), `${date.getDate()}`.padStart(2, '0'))
    mkdirSync(dir, { recursive: true })
    return join(dir, `rollout-${name}.jsonl`)
  }
  const old = oldFile(12, 'old'), stale = oldFile(8, 'stale'), outside = oldFile(30, 'outside')
  writeFileSync(old, json(metadata(root, 'vscode'), event('task_complete', Date.now() - 10000, { turn_id: other })))
  assert.equal((await connect(runtime)).state, 'connected')
  await delay(95)
  assert.equal(existsSync(wake), false)
  assert.equal(notices.length, 0)
  assert.deepEqual(store.load().codex.contribs, owned)
  const ts = Date.now()
  for (const file of [stale, outside]) writeFileSync(file, json(metadata(other, 'exec'), event('task_complete', ts)))
  utimesSync(stale, 1, 1)
  appendFileSync(old, json(event('task_started', ts)))
  await until(() => runtime.feed().counts.running === 1)
  const finish = json(event('task_complete', ts + 1))
  appendFileSync(old, finish + finish)
  await until(() => runtime.feed().counts.running === 0 && notices.length === 1)
  await runtime.stop()
  assert.equal(readFileSync(cfg, 'utf8'), wrapped)
  const restarted = boot()
  assert.equal(codex(await restarted.start()).state, 'connected')
  await delay(95)
  assert.equal(notices.length, 1)
  const result = await restarted.revoke('codex')
  assert.equal(result.revokePending, true); assert.equal(result.reason, 'CONFLICT')
  writeFileSync(join(rolls, 'rollout-after-revoke.jsonl'), json(metadata(child, 'exec'), event('task_complete', Date.now())))
  await delay(90)
  assert.equal(notices.length, 1)
  assert.equal(readFileSync(cfg, 'utf8'), wrapped)
  assert.equal(existsSync(wake), false)
  // A manual restoration of the previous chain makes the pending cleanup safe.
  writeFileSync(cfg, plain)
  assert.equal((await restarted.revoke('codex')).revokePending, false)
  assert.equal(readFileSync(cfg, 'utf8'), prior)
})

test('a live completion after a large append is not silently treated as cold history', async (t) => {
  const { rolls, runtime, events } = fixture(t)
  await runtime.start(); await connect(runtime); await delay(80)
  const file = join(rolls, 'rollout-large.jsonl')
  writeFileSync(file, json(metadata(root, 'exec'), event('task_started', Date.now())))
  await until(() => events.length === 1)
  appendFileSync(file, json({ type: 'ignored', data: 'x'.repeat(1024 * 1024) },
    event('task_complete', Date.now() - 30000, { turn_id: other }), event('task_complete', Date.now())))
  await until(() => events.length === 3)
  assert.equal(events[1][1].replay, true)
  assert.equal(events[2][0].state, 'done')
  assert.equal(events[2][1].replay, false)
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
  const {id,instanceId=null,turnKey=null} = runtime.feed().items[0]
  const expected = {id,instanceId,turnKey}
  await assert.rejects(runtime.invoke('codex', 'resume', root, expected), { code: 'ACTION_UNAVAILABLE' })
  await assert.rejects(runtime.invoke('codex', 'open', child, expected), { code: 'ACTION_UNAVAILABLE' })
  await runtime.invoke('codex', 'open', root, expected)
  assert.deepEqual(opened, ['/Synthetic/Codex.app'])
  const finish = json(event('task_complete', time + 10))
  appendFileSync(r, finish + finish)
  await until(() => runtime.feed().items[0]?.status === 'done')
  assert.equal(notices.length, 1)
  assert.equal(runtime.feed().counts.running, 0)
})

test('Codex name index requires a separate grant, binds complete root IDs, updates silently and clears on revoke', async t => {
  const { cfg, opts, rolls, home } = fixture(t)
  const notices = [], store = memoryConsentStore()
  const boot = () => {
    const rt = createRuntime({ store, adapters: [createCodexAdapter(opts)], projection: createStandaloneProjection(),
      onNotifications: batch => notices.push(...batch) })
    t.after(() => rt.stop())
    return rt
  }
  const first = boot()
  await first.start(); assert.equal((await connect(first)).titlesEnabled, false)
  await first.stop()
  const index = join(home, 'session_index.jsonl'), file = join(rolls, 'rollout-first.jsonl')
  const name = (id, thread_name) => ({ id, thread_name, updated_at: new Date().toISOString() })
  writeFileSync(index, json(name(root, '同名'), name(other, '同名'), name(child, 'PRIVATE_CHILD')))
  const runtime = boot(), saved = readFileSync(cfg, 'utf8')
  assert.equal(codex(await runtime.start()).titlesEnabled, false)
  const item = id => runtime.feed().items.find(row => row.ref === id)
  await delay(80)
  const start = Date.now()
  writeFileSync(file, json(metadata(root, 'cli'), event('task_started', start, { title: 'PRIVATE_EVENT' })))
  writeFileSync(join(rolls, 'rollout-second.jsonl'), json(metadata(other, 'vscode'), event('task_started', start)))
  writeFileSync(join(rolls, 'rollout-child.jsonl'), json(metadata(child, { subagent: { thread_spawn: { parent_thread_id: root } } }), event('task_started', start)))
  await until(() => runtime.feed().counts.running === 2 && item(root).children?.length === 1)
  assert.equal(item(root).title, 'Codex · 无标题')
  const plan = runtime.titlePreview('codex')
  assert.deepEqual(plan.reads, [index]); assert.deepEqual(plan.writes, [])
  assert.match(plan.risks[0], /thread_name/u)
  const accepted = await runtime.connect([{ src: 'codex', planId: plan.planId, allow: true }])
  assert.equal(codex(accepted).titlesEnabled, true)
  assert.equal(readFileSync(cfg, 'utf8'), saved)
  await until(() => item(root).title === '同名' && item(other).title === '同名')
  assert.equal(item(root).children[0].title, 'Codex · 无标题')
  appendFileSync(index, json(name(root.slice(0, -1), 'PRIVATE_SHORT'), name(root.toUpperCase(), '改名 sk-123456789ABC')).trimEnd())
  await delay(80)
  assert.equal(item(root).title, '同名')
  appendFileSync(index, '\n')
  await until(() => item(root).title === '改名 <redacted>')
  assert.equal(item(root).updatedAt, start)
  assert.equal(item(other).title, '同名')
  assert.equal(notices.length, 0)
  appendFileSync(file, json(event('task_complete', Date.now())))
  await until(() => notices.length === 1)
  assert.equal(notices[0].title, '改名 <redacted>')
  appendFileSync(file, json(event('task_started', Date.now() + 1, { turn_id: other })))
  await until(() => runtime.feed().counts.running === 2)
  assert.equal(item(root).title, '改名 <redacted>')
  appendFileSync(index, json({ id: root, title: 'PRIVATE_INCORRECT_FIELD' }, name(other, '/private/tmp/secret')))
  await until(() => item(root).title === 'Codex · 无标题' && item(other).title === 'Codex · 无标题')
  writeFileSync(index, json(name(root, '恢复')))
  await until(() => item(root).title === '恢复')
  rmSync(index); symlinkSync(cfg, index)
  await until(() => item(root).title === 'Codex · 无标题')
  assert.equal(codex(runtime.diagnostics()).state, 'connected')
  assert.doesNotMatch(JSON.stringify([runtime.feed(), notices, store.load()]), /PRIVATE_|sk-123456789ABC|\/private\/tmp\/secret/u)
  await runtime.revoke('codex')
  assert.deepEqual(runtime.feed().items, [])
  assert.equal(notices.length, 1)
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
