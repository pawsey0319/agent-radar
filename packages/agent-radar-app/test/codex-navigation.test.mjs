import test from 'node:test'
import { clickTarget } from './fixtures/providers.mjs'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, renameSync, rmSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { createRuntime } from '../src/runtime.js'
import { createCodexAdapter } from '../src/providers/codex.js'
import { createStandaloneProjection } from '../../radar-core/src/standalone-projection.js'

const A = '10001000-0000-4000-8000-000000000001', B = '10001000-0000-4000-8000-000000000002'
const C = '10001000-0000-4000-8000-000000000003', D = '10001000-0000-4000-8000-000000000004'
const E = '10001000-0000-4000-8000-000000000005', TURN = '22222222-2222-4222-8222-222222222222'
const APP = '/Synthetic/Codex.app'
const ctx = { signal: new AbortController().signal }
const unavailable = { code: 'ACTION_UNAVAILABLE' }
const state = (rows) => rows.find((row) => row.src === 'codex')
async function waitFor(fn) {
  for (let i = 0; i < 100; i++) { if (fn()) return; await delay(20) }
  assert.fail('Codex navigation fixture did not settle')
}
async function fixture(t, options = {}) {
  const Dir = mkdtempSync(join(realpathSync(tmpdir()), 'radar-codex-navigation-'))
  const home = join(Dir, '.codex'), support = join(Dir, 'support')
  const clock = { now: Date.now() }; const date = new Date(clock.now)
  const entries = join(home, 'sessions', `${date.getFullYear()}`, `${date.getMonth() + 1}`.padStart(2, '0'), `${date.getDate()}`.padStart(2, '0'))
  mkdirSync(entries, { recursive: true })
  const calls = [], check = { app: APP, trusted: true, tested: [], failDelivery: false, onVerify: undefined }
  const adapter = createCodexAdapter({ appSupportDirectory: support, codexHome: home, pollMs: 30, now: () => clock.now,
    inspectInstall: () => ({ installed: true, version: 'test-1', app: check.app }),
    verifyNavigation: async (app, ctx) => {
      ctx.signal.throwIfAborted(); check.tested.push(app); check.onVerify?.()
      return check.trusted && app === APP
    },
    openApp: async (app, _ctx, url) => { if (check.failDelivery) { calls.push(['failed', app, url]); throw Error('native rejected') }; calls.push([app, url]) },
    ...options,
  })
  const runtime = createRuntime({ adapters: [adapter], projection: createStandaloneProjection({ now: () => clock.now }), now: () => clock.now })
  t.after(async () => { await runtime.stop(); rmSync(Dir, { recursive: true, force: true }) })
  const filename = (id, stamp = '2026-12-12T04-20-00') => join(entries, `rollout-${stamp}-${id}.jsonl`)
  const content = (id, { source = 'vscode', originator = 'Codex Desktop', ts = clock.now, type = 'task_started' } = {}) =>
    [ { type: 'session_meta', payload: { id, session_id: id, source, originator } },
      { type: 'event_msg', timestamp: new Date(ts).toISOString(), payload: { type, turn_id: TURN } } ].map(JSON.stringify).join('\n') + '\n'
  const put = (id, opts = {}) => { const path = filename(opts.fileId ?? id, opts.stamp); writeFileSync(path, content(id, opts)); return path }
  async function connect() {
    const { plan } = state(await runtime.start())
    const connected = state(await runtime.connect([{ src: 'codex', planId: plan.planId, allow: true }]))
    assert.equal(connected.state, 'connected')
    await delay(95) // let the first read establish the cold-history boundary
    return connected
  }
  const row = (id) => runtime.feed().items.find(({ ref }) => ref === id)
  const invoke = (action, ref) => runtime.invoke('codex', action, ref, clickTarget(row(ref) ?? { id:'absent' }))
  return { Dir, clock, calls, check, adapter, runtime, put, content, filename, connect, row, invoke }
}

test('authorized live Codex Desktop roots navigate individually; plain open never sends a URL', async (t) => {
  const f = await fixture(t)
  assert.equal(f.adapter.capabilities(ctx).includes('resume'), false)
  await assert.rejects(f.adapter.invoke('resume', A, ctx), unavailable)
  assert.deepEqual((await f.connect()).actions, ['open', 'resume'])
  f.put(A); f.put(B)
  await waitFor(() => f.row(A)?.actions.includes('resume') && f.row(B)?.actions.includes('resume'))
  for (const [id, other] of [[A, B], [B, A]]) {
    assert.notEqual(id, other)
    assert.deepEqual(await f.invoke('resume', id), { invoked: true })
    assert.deepEqual(f.calls.at(-1), [APP, `codex://threads/${id}`])
  }
  await f.invoke('open', A)
  assert.deepEqual(f.calls, [[APP, `codex://threads/${A}`], [APP, `codex://threads/${B}`], [APP, undefined]])
  for (const ref of [`codex://threads/${A}`, `${A}?prompt=bad`, `${A}/new`, 'new', E]) {
    await assert.rejects(f.invoke('resume', ref), unavailable)
  }
  assert.equal((await f.runtime.revoke('codex')).authorized, false)
  await assert.rejects(f.invoke('resume', A), { code: 'NOT_CONNECTED' })
  assert.equal(f.calls.length, 3)
})

test('cold history, CLI, child and mismatched filename cannot advertise precision', async (t) => {
  const f = await fixture(t)
  f.put(E, { ts: f.clock.now - 3 })
  await f.connect()
  assert.equal(f.row(E), undefined)
  await assert.rejects(f.invoke('resume', E), unavailable)
  f.put(A, { source: 'exec' })
  f.put(B, { fileId: D })
  f.put(C, { source: { subagent: { thread_spawn: { parent_thread_id: A } } } })
  await waitFor(() => f.row(A)?.children?.length && f.row(B))
  assert.equal(f.row(C), undefined)
  assert.deepEqual(f.row(A).actions, ['open'])
  assert.deepEqual(f.row(B).actions, ['open'])
  for (const ref of [A, B, C]) await assert.rejects(f.invoke('resume', ref), unavailable)
  assert.deepEqual(f.calls, [])
})

test('unverified App only offers open; replacement, signature failure and native delivery failure never silently open', async (t) => {
  await t.test('unverified at attach', async (t) => {
    const f = await fixture(t)
    f.check.trusted = false
    assert.deepEqual((await f.connect()).actions, ['open'])
    f.put(A); await waitFor(() => f.row(A))
    assert.deepEqual(f.row(A).actions, ['open'])
    await assert.rejects(f.invoke('resume', A), unavailable)
    await f.invoke('open', A)
    assert.deepEqual(f.calls, [[APP, undefined]])
  })
  await t.test('degrades after attach only by explicit click', async (t) => {
    const f = await fixture(t)
    await f.connect(); f.put(A); await waitFor(() => f.row(A)?.actions.includes('resume'))
    f.check.app = '/Synthetic/Replaced.app'
    await assert.rejects(f.invoke('resume', A), unavailable)
    f.check.app = APP; f.check.trusted = false
    await assert.rejects(f.invoke('resume', A), unavailable)
    assert.deepEqual(f.calls, [])
    f.check.trusted = true; f.check.failDelivery = true
    await assert.rejects(f.invoke('resume', A), unavailable)
    assert.deepEqual(f.calls, [['failed', APP, `codex://threads/${A}`]])
  })
})

test('revocation during the desktop check fences a pending navigation before native launch', async (t) => {
  const f = await fixture(t)
  await f.connect(); f.put(A); await waitFor(() => f.row(A)?.actions.includes('resume'))
  let revocation
  f.check.onVerify = () => { revocation = f.runtime.revoke('codex') }
  await assert.rejects(f.invoke('resume', A), { code: 'NOT_AUTHORIZED' })
  assert.equal((await revocation).authorized, false)
  assert.deepEqual(f.calls, [])
})

test('navigation revalidates after the asynchronous app check', async (t) => {
  const f = await fixture(t)
  await f.connect(); const path = f.put(A); await waitFor(() => f.row(A)?.actions.includes('resume'))
  f.check.onVerify = () => writeFileSync(path, f.content(B))
  await assert.rejects(f.invoke('resume', A), unavailable)
  assert.deepEqual(f.calls, [])
})

test('navigation rechecks on-disk evidence against expiry, duplicate, replacement and rewrite', async (t) => {
  const attacks = {
    expired: (f) => { f.clock.now += 30 * 60_000 },
    duplicate: (f) => f.put(A, { stamp: '2026-12-12T04-20-01' }),
    symlink: (f, file) => { const moved = join(f.Dir, 'moved'); renameSync(file, moved); symlinkSync(moved, file) },
    rewrite: (f, file) => writeFileSync(file, f.content(A, { type: 'task_complete' })),
    wrongId: (f, file) => writeFileSync(file, f.content(B)),
    removed: (_f, file) => rmSync(file),
  }
  for (const [label, attack] of Object.entries(attacks)) await t.test(label, async (t) => {
    const f = await fixture(t)
    await f.connect(); const file = f.put(A); await waitFor(() => f.row(A)?.actions.includes('resume'))
    attack(f, file)
    await assert.rejects(f.invoke('resume', A), unavailable)
    assert.deepEqual(f.calls, [])
  })
})
