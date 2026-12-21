import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { createRuntime, contractError, fileConsentStore, SOURCES } from '../src/runtime.js'
import { clickTarget, projectionFixture, rootFixture, select, sourceFixture } from './fixtures/providers.mjs'

const row = (r, src) => r.diagnostics().find((d) => d.src === src)
const approve = async (runtime, sources) => {
  const rows = await runtime.discover()
  return runtime.connect(sources.map(src => select(rows, src)))
}

test('discovery is independent of installation, consent, DSH and task state', async () => {
  const projection = projectionFixture()
  const cc = sourceFixture('claude-code', { write: true })
  const codex = sourceFixture('codex')
  codex.detect = () => { throw Object.assign(new Error('secret'), { code: 'EACCES' }) }
  const desktop = sourceFixture('claude-desktop')
  desktop.installed = false
  const du = sourceFixture('dumate')
  du.detect = () => new Promise(() => {})
  const work = sourceFixture('workbuddy')
  const r = createRuntime({ adapters: [cc, codex, desktop, du, work], projection, timeoutMs: 30 })
  const scan = await r.start()
  assert.deepEqual(scan.map((d) => d.src), SOURCES)
  const rows = await r.discover()
  assert.equal(row(r, 'claude-code').state, 'not-running')
  assert.equal(row(r, 'codex').reason, 'PERMISSION_DENIED')
  assert.equal(row(r, 'dumate').reason, 'TIMEOUT')
  assert.equal(row(r, 'dsh').reason, 'NO_ADAPTER')
  assert.equal(row(r, 'claude-desktop').state, 'not-installed')
  assert.equal(r.feed().counts.running, 0)
  assert.equal(cc.stats.applied, 0)
  await r.connect([select(rows, 'claude-code', false), select(rows, 'workbuddy')])
  assert.equal(cc.stats.applied, 0)
  assert.equal(row(r, 'workbuddy').state, 'connected')
  assert.deepEqual(projection.events, [])
  assert.deepEqual(projection.links, [['workbuddy', true]])
  await r.stop()
})

test('rechecks plan and version, rejects drift, explicit consent and idempotent repeated apply', async () => {
  const cc = sourceFixture('claude-code', { write: true })
  const r = createRuntime({ adapters: [cc] })
  let preview = select(await r.start(), cc.id)
  cc.version = 'fixture-2'
  await r.connect([preview])
  assert.equal(row(r, cc.id).reason, 'VERSION_CHANGED')
  preview = select(r.diagnostics(), cc.id)
  cc.hash = 'b'.repeat(64)
  await r.connect([preview])
  assert.equal(row(r, cc.id).reason, 'CONFIG_DRIFT')
  assert.equal(cc.stats.applied, 0)
  preview = select(r.diagnostics(), cc.id)
  await Promise.all([r.connect([preview]), r.connect([preview]), r.connect([preview])])
  assert.equal(cc.stats.applied, 1)
  assert.equal(row(r, cc.id).state, 'connected')
  assert.equal(r.feed().ok, false) // scaffold must never claim a working production projection
  await r.stop()
})

test('passes replay and cursor only from connected source, fences stale callbacks and authorizes current actions', async () => {
  const cc = sourceFixture('claude-code')
  const projection = projectionFixture()
  const r = createRuntime({ adapters: [cc], projection })
  await r.connect([select(await r.start(), cc.id)])
  const oldEmit = cc.emit
  assert.equal(cc.emit({ ...rootFixture, src: 'codex' }, { replay: false }), false)
  assert.equal(cc.emit(rootFixture, {}), false)
  assert.equal(cc.emit(rootFixture, { replay: true, cursor: 42 }), true)
  assert.deepEqual(projection.events, [[{ ...rootFixture, src: cc.id }, { replay: true }]])
  const expected = clickTarget(r.feed().items[0])
  await assert.rejects(r.invoke(cc.id, 'approve', rootFixture.sessionId, expected), { code: 'ACTION_UNAVAILABLE' })
  await assert.rejects(r.invoke(cc.id, 'open', 'another-ref', expected), { code: 'ACTION_UNAVAILABLE' })
  assert.deepEqual(await r.invoke(cc.id, 'open', rootFixture.sessionId, expected), { invoked: true })
  assert.deepEqual(cc.stats.invoked, [['open', rootFixture.sessionId]])
  cc.disconnect('OFFLINE')
  assert.equal(oldEmit(rootFixture, { replay: false }), false)
  await r.discover()
  assert.equal(row(r, cc.id).state, 'connected')
  assert.equal(cc.stats.cursor, 42)
  assert.deepEqual(projection.links, [[cc.id, true], [cc.id, false], [cc.id, true]])
  await r.stop()
  assert.equal(cc.stats.unsubscribed, 2)
})

test('ambiguous references and a disconnect during a deferred action never reach native delivery', async (t) => {
  const adapter = sourceFixture('codex')
  const projection = projectionFixture()
  const original = projection.snapshot
  const r = createRuntime({ adapters: [adapter], projection })
  t.after(r.stop)
  await r.connect([select(await r.start(), adapter.id)])
  adapter.emit(rootFixture, { replay: false })
  const expected = clickTarget(r.feed().items[0])
  projection.snapshot = () => {
    const feed = original()
    feed.items.push({ ...feed.items[0], id: 'another-root', actions: [] })
    return feed
  }
  await assert.rejects(r.invoke('codex', 'open', rootFixture.sessionId, expected), { code: 'ACTION_UNAVAILABLE' })
  projection.snapshot = original
  adapter.invoke = async (action, ref, { signal }) => {
    adapter.disconnect('OFFLINE')
    await Promise.resolve()
    signal.throwIfAborted()
    adapter.stats.invoked.push([action, ref])
  }
  await assert.rejects(r.invoke('codex', 'open', rootFixture.sessionId, expected), { code: 'OFFLINE' })
  assert.deepEqual(adapter.stats.invoked, [])
})

test('invalid and failed authorizations are per-source; stop unsubscribes without removing persisted consent', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'radar-consent-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = fileConsentStore(dir)
  const cc = sourceFixture('claude-code', { write: true })
  const codex = sourceFixture('codex', { write: true })
  const work = sourceFixture('workbuddy', { path: '/fixture/.credentials.json' })
  let conflict = true
  const revoke = cc.revoke
  cc.revoke = function (contribs) {
    if (conflict) throw contractError('CONFLICT')
    revoke.call(this, contribs)
  }
  codex.apply = () => { throw new Error('raw token must not escape') }
  const codexRevoke = codex.revoke
  codex.revoke = () => { throw contractError('CONFLICT') }
  const r = createRuntime({ adapters: [cc, codex, work], store })
  const scan = await r.start()
  assert.equal(row(r, work.id).reason, 'INVALID_PLAN')
  await r.connect([select(scan, cc.id), select(scan, codex.id)])
  assert.equal(row(r, cc.id).state, 'connected')
  assert.equal(row(r, codex.id).reason, 'ADAPTER_ERROR')
  assert.equal(row(r, codex.id).revokePending, true)
  const path = join(dir, 'consents.v1.json')
  assert.equal((await stat(path)).mode & 0o777, 0o600)
  assert.doesNotMatch(await readFile(path, 'utf8'), /raw token|attach fixture|aaaaaa/)
  await r.stop()
  const second = createRuntime({ adapters: [cc, codex, work], store })
  await second.start()
  assert.equal(row(second, cc.id).state, 'connected')
  assert.equal(cc.stats.applied, 1)
  await second.revoke(cc.id)
  assert.equal(row(second, cc.id).reason, 'CONFLICT')
  assert.equal(row(second, cc.id).authorized, false)
  conflict = false
  await second.revoke(cc.id)
  assert.deepEqual(cc.stats.revoked, [[{ path: '/fixture/session.jsonl', marker: 'agent-radar:claude-code' }]])
  codex.revoke = codexRevoke
  await second.revoke(codex.id)
  assert.equal(row(second, codex.id).revokePending, false)
  assert.deepEqual(store.load(), {})
  await second.stop()
})

test('F1: the real Claude Code provider rolls back exact settings bytes after a blocked socket; Desktop still connects', { skip: process.platform !== 'darwin' }, async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'radar-f1-')))
  t.after(() => rm(home, { recursive: true, force: true }))
  const { createClaudeCodeAdapter } = await import('../src/providers/claude-code.js')
  const support = join(home, 'support'), settings = join(home, '.claude', 'settings.json')
  const hookScript = join(home, 'hook.js'), cli = join(home, 'claude')
  await mkdir(support, { mode: 0o700 })
  await mkdir(join(home, '.claude'), { mode: 0o700 })
  const original = Buffer.from('{ "feature": true, "hooks": { "Stop": [{ "matcher": "vendor", "hooks": [{ "type": "command", "command": "existing-hook" }] }] } }\n')
  await writeFile(settings, original, { mode: 0o600 })
  const socket = join(support, 'claude-code.v1.sock')
  await writeFile(socket, 'do not remove', { mode: 0o600 })
  await writeFile(cli, '#!/bin/sh\nprintf "2.1.332 (Claude Code)\\n"\n', { mode: 0o700 })
  await writeFile(hookScript, '// placeholder; never executed\n', { mode: 0o600 })
  const oldCwd = process.cwd()
  process.chdir(support)
  const cc = createClaudeCodeAdapter({ home, appSupportDirectory: support, hookNode: process.execPath, hookScript, claudePath: cli })
  const desktop = sourceFixture('claude-desktop')
  const projection = projectionFixture(), store = fileConsentStore(support)
  const runtime = createRuntime({ adapters: [cc, desktop], projection, store })
  try {
    await runtime.start()
    await approve(runtime, [cc.id, desktop.id])
    assert.equal(row(runtime, cc.id).reason, 'CONFLICT')
    assert.equal(row(runtime, cc.id).authorized, false)
    assert.equal(row(runtime, cc.id).revokePending, false)
    assert.equal(row(runtime, desktop.id).state, 'connected')
    assert.deepEqual(projection.links, [[desktop.id, true]])
    assert.deepEqual(await readFile(settings), original)
    assert.equal(await readFile(socket, 'utf8'), 'do not remove')
    assert.deepEqual(Object.keys(store.load()), [desktop.id])
  } finally { await runtime.stop(); process.chdir(oldCwd) }
})

async function transactionFixture(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'radar-txn-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'host-settings'), original = Buffer.from('vendor settings\n')
  await writeFile(path, original)
  const base = fileConsentStore(dir), cc = sourceFixture('claude-code'), codex = sourceFixture('codex'), projection = projectionFixture()
  const existing = { path: join(dir, 'existing'), marker: 'agent-radar:existing' }
  const addition = { path, marker: 'agent-radar:addition' }
  const scopes = { reads: [existing.path], writes: [existing], dialogs: [], risks: [] }
  const previous = { status: 'active', scope: scopes, contribs: [existing] }
  let fault, rollbackFault, unsubscribeFault, unsubscribeCount = 0, subscribeCount = 0
  let denyWrites = false
  const store = { load: base.load, loadRecovery: base.loadRecovery, saveRecovery: base.saveRecovery, save(src, record) {
    if (src === cc.id && denyWrites) throw Error('storage unavailable for failed source')
    if (src === cc.id && record?.status === 'active' && record.contribs.some(c => c.path === path) && fault) {
      const phase = fault
      fault = undefined
      if (phase === 'after' || phase === 'ambiguous') base.save(src, record)
      if (phase === 'ambiguous') denyWrites = true
      if (phase === 'missing') return // a false success must fail the read-back check
      throw Error('storage failed')
    }
    base.save(src, record)
  } }
  cc.plan = async () => ({ reads: [path], writes: [{ ...addition,
    beforeHash: createHash('sha256').update(await readFile(path)).digest('hex'), diff: '+ owned contribution' }], dialogs: [], risks: [] })
  cc.apply = async () => { await writeFile(path, Buffer.concat([original, Buffer.from('owned contribution\n')])); return [addition] }
  cc.revoke = async (contribs, ctx) => {
    assert.deepEqual(contribs, [addition])
    if (rollbackFault) await rollbackFault(ctx)
    await writeFile(path, original)
  }
  cc.subscribe = (_cursor, emit) => {
    subscribeCount++
    assert.equal(emit(rootFixture, { replay: false, cursor: 73 }), true)
    return { async unsubscribe() { unsubscribeCount++; if (unsubscribeFault) await unsubscribeFault() } }
  }
  const runtime = () => createRuntime({ adapters: [cc, codex], projection, store, timeoutMs: 80 })
  return { dir, path, original, base, cc, codex, projection, runtime, previous, addition,
    failCommit: value => { fault = value }, failRollback: fn => { rollbackFault = fn }, failUnsubscribe: fn => { unsubscribeFault = fn },
    restoreStorage: () => { denyWrites = false },
    unsubscribed: () => unsubscribeCount, subscribed: () => subscribeCount }
}

test('authorization commit failure before or after write does not leak events or hitchhike on another save', async (t) => {
  for (const phase of ['before', 'after', 'missing']) {
    const f = await transactionFixture(t)
    f.failCommit(phase)
    const r = f.runtime()
    try {
      await r.start()
      await approve(r, [f.cc.id])
      assert.equal(row(r, f.cc.id).reason, 'STORAGE_ERROR')
      assert.equal(row(r, f.cc.id).authorized, false)
      assert.equal(row(r, f.cc.id).revokePending, false)
      assert.deepEqual(f.projection.events, [])
      assert.deepEqual(f.projection.links, [])
      assert.equal(f.unsubscribed(), 1)
      assert.deepEqual(await readFile(f.path), f.original)
      assert.deepEqual(f.base.load(), {})
      await approve(r, [f.codex.id])
      assert.equal(f.base.load()[f.codex.id].status, 'active')
      assert.equal(f.base.load()[f.cc.id], undefined)
      assert.equal(row(r, f.cc.id).authorized, false)
      await approve(r, [f.cc.id])
      assert.equal(f.projection.events.length, 1)
      assert.equal(row(r, f.cc.id).state, 'connected')
    } finally { await r.stop() }
  }
})

test('rollback conflict preserves previous authorization and unrelated bytes across restart until explicit cleanup', async (t) => {
  const f = await transactionFixture(t)
  f.base.save(f.cc.id, f.previous)
  f.failCommit('before')
  f.failRollback(() => { throw contractError('CONFLICT') })
  const first = f.runtime()
  try {
    await first.start()
    await approve(first, [f.cc.id, f.codex.id])
    assert.equal(row(first, f.cc.id).reason, 'STORAGE_ERROR')
    assert.equal(row(first, f.cc.id).cleanupReason, 'CONFLICT')
    assert.equal(row(first, f.cc.id).authorized, false)
    assert.equal(row(first, f.cc.id).revokePending, true)
    assert.deepEqual(f.base.load()[f.cc.id], { status: 'pending', contribs: [f.addition], previous: f.previous })
    assert.equal(row(first, f.codex.id).state, 'connected')
    assert.deepEqual(f.projection.events, [])
  } finally { await first.stop() }
  const second = f.runtime()
  try {
    await second.start()
    assert.equal(row(second, f.cc.id).revokePending, true)
    assert.equal(row(second, f.cc.id).authorized, false)
    assert.equal(f.subscribed(), 1)
    f.failRollback(undefined)
    assert.equal((await second.revoke(f.cc.id)).revokePending, false)
    assert.deepEqual(f.base.load()[f.cc.id], f.previous)
    assert.deepEqual(await readFile(f.path), f.original)
  } finally { await second.stop() }
})

test('an ambiguous on-disk active record remains fenced through another source save and restart', async (t) => {
  const f = await transactionFixture(t)
  f.failCommit('ambiguous')
  const first = f.runtime()
  try {
    await first.start()
    await approve(first, [f.cc.id, f.codex.id])
    assert.equal(row(first, f.cc.id).cleanupReason, 'STORAGE_ERROR')
    assert.equal(row(first, f.cc.id).authorized, false)
    assert.equal(row(first, f.codex.id).state, 'connected')
    assert.deepEqual(f.base.loadRecovery(), { [f.cc.id]: { status: 'pending', contribs: [f.addition], previous: null } })
    assert.equal(f.base.load()[f.cc.id].status, 'active') // bytes written even though commit reported an error
  } finally { await first.stop() }
  const second = f.runtime()
  try {
    await second.start()
    assert.equal(f.subscribed(), 1)
    assert.equal(row(second, f.cc.id).revokePending, true)
    assert.equal(row(second, f.cc.id).authorized, false)
    f.restoreStorage()
    assert.equal((await second.revoke(f.cc.id)).revokePending, false)
    assert.equal(f.base.load()[f.cc.id], undefined)
    assert.deepEqual(f.base.loadRecovery(), {})
    assert.deepEqual(await readFile(f.path), f.original)
    assert.deepEqual(f.projection.events, [])
  } finally { await second.stop() }
})

test('rollback timeout stays pending and cannot run a second write before the first settles', async (t) => {
  const f = await transactionFixture(t)
  f.failCommit('before')
  let release, revocations = 0
  f.failRollback(async () => {
    revocations++
    await new Promise(resolve => { release = resolve })
  })
  const r = f.runtime()
  try {
    await r.start()
    await approve(r, [f.cc.id])
    assert.equal(row(r, f.cc.id).cleanupReason, 'TIMEOUT')
    assert.equal((await r.revoke(f.cc.id)).revokePending, true)
    assert.equal(revocations, 1)
    release()
    f.failRollback(undefined)
    await delay(20)
    assert.equal((await r.revoke(f.cc.id)).revokePending, false)
    assert.deepEqual(await readFile(f.path), f.original)
  } finally { await r.stop() }
})

test('a late subscribe cannot publish or race a retry after timeout; failed unsubscribe remains actionable', async (t) => {
  const f = await transactionFixture(t)
  const realSubscribe = f.cc.subscribe
  let resolveLate
  f.cc.subscribe = async (...args) => {
    const subscription = realSubscribe(...args)
    await new Promise(resolve => { resolveLate = resolve })
    return subscription
  }
  const r = f.runtime()
  f.failUnsubscribe(() => { throw contractError('CONFLICT') })
  try {
    await r.start()
    await approve(r, [f.cc.id])
    assert.equal(row(r, f.cc.id).reason, 'TIMEOUT')
    assert.equal(row(r, f.cc.id).authorized, false)
    assert.deepEqual(f.projection.events, [])
    await approve(r, [f.cc.id])
    assert.equal(f.subscribed(), 1)
    resolveLate()
    await delay(20)
    assert.equal(row(r, f.cc.id).cleanupReason, 'CONFLICT')
    assert.equal(row(r, f.cc.id).revokePending, true)
    f.failUnsubscribe(undefined)
    await r.revoke(f.cc.id)
    assert.equal(row(r, f.cc.id).revokePending, false)
    assert.deepEqual(await readFile(f.path), f.original)
  } finally { await r.stop() }
})

test('spawned pipe fixture exposes feed, diagnostics and lifecycle with home-free environment', { timeout: 5000 }, async (t) => {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./fixtures/pipe-child.mjs', import.meta.url))], {
    stdio: ['pipe', 'pipe', 'pipe'], env: {},
  })
  t.after(() => child.kill())
  const exited = once(child, 'exit')
  const lines = createInterface({ input: child.stdout })
  const inbox = new Map()
  const pushes = []
  lines.on('line', (line) => {
    const result = JSON.parse(line)
    if (result.event) pushes.push(result)
    else inbox.get(result.id)?.(result)
  })
  let seq = 0
  function ask(method, params = {}) {
    const id = ++seq
    return new Promise((resolve) => { inbox.set(id, resolve); child.stdin.write(JSON.stringify({ id, method, params }) + '\n') })
  }
  const { result } = await ask('discover')
  assert.equal(result.length, 6)
  assert.equal((await ask('feed')).result.items.length, 0)
  assert.equal((await ask('connect', { selections: [select(result, 'claude-code')] })).ok, true)
  const clicked = (await ask('feed')).result.items[0]
  assert.equal(clicked.src, 'claude-code')
  assert.ok(pushes.some(({ event, data }) => event === 'feed' && data.counts.running === 1))
  assert.equal((await ask('invoke', { src: 'claude-code', action: 'open', ref: 'fixture-root', expected:clickTarget(clicked) })).ok, true)
  assert.equal((await ask('not-a-method')).code, 'INVALID_REQUEST')
  assert.deepEqual((await ask('stop')).result, { stopped: true })
  assert.deepEqual(await exited, [0, null])
})
