import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createRuntime, contractError, memoryConsentStore } from '../src/runtime.js'
import { createStandaloneProjection } from '../../radar-core/src/standalone-projection.js'
import { select, sourceFixture } from './fixtures/providers.mjs'

const src = 'dsh'
const line = (runtime) => runtime.diagnostics().find(r => r.src === src)
function fakeClock() {
  let n = 1_800_000_000_000, seq = 0
  const tasks = new Map(), delays = []
  return { now: () => n, delays, tasks, tick: ms => { n += ms },
    set(fn, ms) { delays.push(ms); tasks.set(++seq, { due: n + ms, fn }); return seq },
    clear(id) { tasks.delete(id) },
    async fire() {
      assert.equal(tasks.size, 1)
      const [id, { due, fn }] = tasks.entries().next().value
      tasks.delete(id); n = Math.max(n, due); fn()
      await this.settle()
    },
    async settle() { await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setImmediate(resolve)) },
  }
}
function fixture({ timeoutMs } = {}) {
  const f = fakeClock(), base = memoryConsentStore(), notices = [], seen = []
  const c = createStandaloneProjection({ now: f.now })
  const adapters = [sourceFixture(src), sourceFixture('claude-desktop')]
  const a = adapters[0], other = adapters[1]
  const control = { offline: false, reads: ['/fixture/approved'], risks: ['verified peer A'], write: false, planError: undefined,
    probes: 0, saves: 0, open: 0, starts: 0, max: 0 }
  const detect = a.detect, subscribe = a.subscribe
  a.detect = function () { control.probes++; return detect.call(this) }
  a.plan = () => {
    if (control.planError) throw contractError(control.planError)
    if (control.offline) throw contractError('OFFLINE')
    return { reads: control.reads, risks: control.risks, dialogs: [], writes: control.write ? [{ path: '/fixture/approved',
      marker: 'agent-radar:fixture', beforeHash: 'a'.repeat(64), diff: '+ injected fixture write' }] : [] }
  }
  a.subscribe = function (cursor, emit, ctx) {
    control.starts++
    control.max = Math.max(control.max, ++control.open)
    const s = subscribe.call(this, cursor, emit, ctx)
    return { unsubscribe() { control.open--; s.unsubscribe() } }
  }
  const store = { ...base, save(...args) { control.saves++; base.save(...args) } }
  const opts = { adapters, store, timeoutMs, now: f.now, retryClock: f, projection: { ...c,
    ingest(e, m) { seen.push({ e, m }); return c.ingest(e, m) } }, onNotifications: batch => notices.push(...batch) }
  const live = (adapter, { state = 'running', replay = false, sessionId = 'root', cursor, ts = f.now() } = {}) =>
    adapter.emit({ kind: 'session', state, sessionId, ts, root: true }, { replay, cursor })
  const runtime = () => createRuntime(opts)
  const authorize = async (r) => {
    const rows = await r.start()
    return r.connect(adapters.map(x => select(rows, x.id)))
  }
  return { f, base, a, other, control, notices, seen, runtime, authorize, live }
}

test('automatic short/long reconnect is read-only, silent on backlog, reuses cursor and resets retry resources', async () => {
  const x = fixture(), r = x.runtime()
  try {
    await x.authorize(r)
    x.live(x.a, { cursor: 9 }); x.live(x.other)
    const consent = x.base.load(), writes = x.control.saves
    for (const offlineRetries of [0, 7, 0]) {
      x.control.offline = true
      const oldEmit = x.a.emit
      x.a.disconnect('OFFLINE')
      await x.f.settle()
      assert.equal(r.feed().items.find(i => i.src === src).status, 'stale')
      assert.equal(oldEmit({ kind: 'session', state: 'failed', sessionId: 'root', ts: x.f.now() }, { replay: false }), false)
      for (let i = 0; i < offlineRetries; i++) await x.f.fire()
      x.control.offline = false
      await x.f.fire()
      assert.equal(line(r).state, 'connected')
      assert.equal(x.a.stats.cursor, 9)
      assert.equal(r.feed().items.find(i => i.src === src).status, 'stale')
      x.live(x.a, { sessionId: 'backlog', state: 'done', ts: x.f.now() - 2, cursor: 9 })
      assert.equal(x.seen.at(-1).m.replay, true)
      assert.ok(!r.feed().items.some(i => i.id.endsWith(':backlog')))
      x.f.tick(100)
      x.live(x.a, { cursor: 9 }); x.live(x.other)
      assert.equal(r.feed().counts.running, 2)
      assert.equal(x.notices.length, 0)
      assert.equal(x.f.tasks.size, 0)
    }
    assert.deepEqual(x.f.delays, [1000, 1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000, 1000])
    assert.equal(x.control.max, 1)
    assert.equal(x.control.open, 1)
    assert.equal(x.a.stats.applied, 1)
    assert.equal(x.control.saves, writes)
    assert.deepEqual(x.base.load(), consent)
  } finally { await r.stop(); assert.equal(x.control.open, 0) }
})

test('cold worker resumes a versioned grant when a temporarily offline source later starts; older grants need explicit confirmation', async () => {
  const x = fixture(), first = x.runtime()
  await x.authorize(first); await first.stop()
  x.control.offline = true
  const cold = x.runtime()
  try {
    await cold.start()
    assert.equal(line(cold).reason, 'OFFLINE')
    assert.equal(x.f.tasks.size, 1)
    x.control.offline = false
    await x.f.fire()
    assert.equal(line(cold).state, 'connected')
    assert.equal(cold.feed().counts.running, 0)
    assert.equal(x.notices.length, 0)
  } finally { await cold.stop() }
  const old = x.base.load()[src]; delete old.scope.version; x.base.save(src, old)
  const legacy = x.runtime()
  try {
    const rows = await legacy.start()
    assert.equal(line(legacy).reason, 'NOT_AUTHORIZED')
    assert.equal(line(legacy).authorized, true)
    assert.equal(x.f.tasks.size, 0)
    assert.equal(x.base.load()[src].scope.version, undefined)
    await legacy.connect([select(rows, src)])
    assert.equal(line(legacy).state, 'connected')
    assert.equal(x.base.load()[src].scope.version, 'fixture-1')
    assert.equal(x.a.stats.applied, 2) // Explicit confirmation follows the normal adapter checks.
  } finally { await legacy.stop() }
})

test('permission/unsupported/config errors, absence of version, and drift stop automatic retries; existing grants remain revocable', async (t) => {
  for (const [name, change, expected, starts] of [
    ['permission', x => { x.control.planError = 'PERMISSION_DENIED' }, 'PERMISSION_DENIED', 1],
    ['unsupported', x => { x.control.planError = 'UNSUPPORTED' }, 'UNSUPPORTED', 1],
    ['scope', x => { x.control.reads = ['/fixture/other'] }, 'NOT_AUTHORIZED', 1],
    ['peer', x => { x.control.risks = ['verified peer B'] }, 'NOT_AUTHORIZED', 1],
    ['writes', x => { x.control.write = true }, 'NOT_AUTHORIZED', 1],
    ['version', x => { x.a.version = 'fixture-2' }, 'VERSION_CHANGED', 1],
  ]) await t.test(name, async () => {
    const x = fixture(), r = x.runtime()
    try {
      await x.authorize(r)
      x.a.disconnect('OFFLINE')
      await x.f.settle()
      change(x)
      await x.f.fire()
      assert.equal(line(r).reason, expected)
      assert.equal(x.f.tasks.size, 0)
      assert.equal(x.control.starts, starts)
      assert.equal(x.a.stats.applied, 1)
      assert.equal((await r.revoke(src)).authorized, false)
    } finally { await r.stop() }
  })
  const x = fixture(), first = x.runtime()
  await x.authorize(first); await first.stop()
  x.a.version = 'fixture-2'
  const cold = x.runtime()
  try {
    const rows = await cold.start()
    assert.equal(line(cold).reason, 'VERSION_CHANGED')
    assert.equal(x.f.tasks.size, 0)
    // A fresh explicit preview may confirm a changed version. Ordinary discovery must not attach.
    const next = await cold.discover()
    assert.equal(line(cold).state, 'detected')
    await cold.connect([select(next, src)])
    assert.equal(line(cold).state, 'connected')
    assert.equal(x.base.load()[src].scope.version, 'fixture-2')
    assert.ok(rows.find(i => i.src === src).authorized)
  } finally { await cold.stop() }
})

test('revoke and stop cancel pending retries and fence in-flight pauses', async (t) => {
  for (const method of ['revoke', 'stop']) await t.test(method, async () => {
    const x = fixture(), r = x.runtime()
    try {
      await x.authorize(r)
      x.a.disconnect('OFFLINE')
      await x.f.settle()
      let release
      x.a.plan = () => new Promise(resolve => { release = resolve })
      await x.f.fire()
      assert.equal(typeof release, 'function')
      await r[method](src)
      release({ reads: ['/fixture/approved'], risks: ['verified peer A'], dialogs: [], writes: [] })
      await x.f.settle()
      assert.equal(x.control.starts, 1)
      assert.equal(x.control.open, 0)
      assert.equal(x.f.tasks.size, 0)
      assert.notEqual(line(r).state, 'connected')
    } finally { await r.stop() }
  })
  const x = fixture(), r = x.runtime()
  try {
    await x.authorize(r)
    x.a.disconnect('OFFLINE'); await x.f.settle()
    const [queued] = x.f.tasks.values()
    await r.revoke(src)
    queued.fn(); await x.f.settle()
    assert.equal(x.control.starts, 1)
    assert.equal(x.f.tasks.size, 0)
  } finally { await r.stop() }
})

test('a timed-out inspection may retry only after the underlying probe settles', async () => {
  const x = fixture({ timeoutMs: 25 }), r = x.runtime()
  try {
    await x.authorize(r)
    x.a.disconnect('OFFLINE'); await x.f.settle()
    const original = x.a.plan
    let finish
    x.a.plan = () => new Promise(resolve => { finish = resolve })
    await x.f.fire()
    for (let i = 0; i < 30 && line(r).reason !== 'TIMEOUT'; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(line(r).reason, 'TIMEOUT')
    assert.equal(x.f.tasks.size, 0)
    x.a.plan = original
    finish(original()); await x.f.settle()
    assert.equal(x.f.tasks.size, 1)
    await x.f.fire()
    assert.equal(line(r).state, 'connected')
    assert.equal(x.control.max, 1)
  } finally { await r.stop() }
})

test('a timed-out inspection that ignores abort cannot overlap another probe', async () => {
  const x = fixture({ timeoutMs: 25 }), r = x.runtime()
  try {
    await x.authorize(r)
    x.a.disconnect('OFFLINE'); await x.f.settle()
    const original = x.a.plan
    let finish, calls = 0
    x.a.plan = () => { calls++; return new Promise(resolve => { finish = resolve }) }
    await x.f.fire()
    for (let i = 0; i < 30 && line(r).reason !== 'TIMEOUT'; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(line(r).reason, 'TIMEOUT')
    assert.equal(x.f.tasks.size, 0)
    assert.equal((await r.discover()).find(row => row.src === src).reason, 'TIMEOUT')
    assert.equal(calls, 1)
    x.live(x.other); assert.equal(r.feed().counts.running, 1)
    finish(original()); await x.f.settle()
    assert.equal(x.f.tasks.size, 1)
    x.a.plan = original
    assert.equal((await r.discover()).find(row => row.src === src).state, 'connected')
    assert.equal(x.f.tasks.size, 0)
    assert.equal(x.control.max, 1)
  } finally { await r.stop() }
})

function deferred() {
  let resolve, reject
  const promise = new Promise((accept, decline) => { resolve = accept; reject = decline })
  return { promise, resolve, reject }
}
async function until(predicate) {
  for (let i = 0; i < 100 && !predicate(); i++) await delay(10)
  assert.ok(predicate(), 'condition not reached')
}
async function pausedReattach() {
  const x = fixture({ timeoutMs: 65 }), r = x.runtime(), sub = deferred(), disposal = deferred()
  await x.authorize(r)
  x.live(x.a, { cursor: 11 }); x.live(x.other)
  x.a.disconnect('OFFLINE'); await x.f.settle()
  const consent = x.base.load(), saves = x.control.saves, original = x.a.subscribe
  let emit, signal, calls = 0, closes = 0, pending = 0
  x.a.subscribe = async function (cursor, callback, ctx) {
    calls++; pending++
    assert.equal(x.control.open, 0, 'new resource overlapped the previous one')
    assert.equal(cursor, 11)
    emit = callback; signal = ctx.signal
    try {
      await sub.promise
      const live = original.call(this, cursor, callback, ctx)
      return { async unsubscribe() { closes++; await disposal.promise; live.unsubscribe() } }
    } finally { pending-- }
  }
  const fire = async () => {
    await x.f.fire()
    await until(() => signal?.aborted && line(r).reason === 'TIMEOUT')
    assert.equal(x.f.tasks.size, 0)
    assert.equal(r.diagnostics().find(row => row.src === 'claude-desktop').state, 'connected')
    assert.equal(r.feed().counts.running, 1)
  }
  const late = () => emit({ kind: 'session', sessionId: 'late', root: true, state: 'done', ts: x.f.now() }, { replay: false })
  const unchanged = () => {
    assert.equal(x.notices.length, 0)
    assert.equal(x.a.stats.applied, 1)
    assert.equal(x.control.saves, saves)
    assert.deepEqual(x.base.load(), consent)
  }
  return { x, r, original, sub, disposal, fire, late, unchanged,
    counts: () => ({ calls, closes, pending }),
    async finish() { sub.resolve(); disposal.resolve(); await r.stop() } }
}

test('timed-out reattach preserves one same-epoch retry through actual subscribe and successful disposal settlement', async t => {
  for (const order of ['late abort rejection', 'cleanup before its deadline', 'cleanup after its deadline']) await t.test(order, async () => {
    const p = await pausedReattach(), { x, r } = p
    try {
      await p.fire()
      assert.equal(p.late(), false)
      if (order === 'late abort rejection') p.sub.reject(Object.assign(Error('aborted'), { name: 'AbortError', code: 'ABORT_ERR' }))
      else {
        p.sub.resolve(); await until(() => p.counts().closes === 1)
        assert.equal(x.control.open, 1)
        assert.equal(p.late(), false)
        assert.equal(x.f.tasks.size, 0)
        const before = x.control.probes
        const snapshots = await Promise.all([r.discover(), r.discover()])
        assert.ok(snapshots.every(rows => rows.find(row => row.src === src).revokePending))
        assert.equal(x.control.probes, before)
        if (order === 'cleanup after its deadline') await delay(100)
        assert.equal(line(r).revokePending, true)
        assert.equal(x.f.tasks.size, 0)
        p.disposal.resolve()
      }
      await until(() => x.f.tasks.size === 1)
      assert.equal(line(r).revokePending, false)
      assert.equal(x.control.open, 0)
      assert.equal(p.late(), false)
      p.unchanged()
      x.a.subscribe = p.original
      const [[id, ticket]] = x.f.tasks.entries()
      x.f.tasks.delete(id); x.f.tick(2000)
      ticket.fn(); ticket.fn() // Duplicate delivery before the serial turn starts.
      await x.f.settle()
      ticket.fn(); await x.f.settle()
      assert.equal(line(r).state, 'connected')
      assert.equal(x.f.tasks.size, 0)
      assert.deepEqual(x.f.delays, [1000, 2000])
      assert.equal(p.counts().calls, 1)
      assert.equal(x.control.starts, order === 'late abort rejection' ? 2 : 3)
      assert.equal(x.control.max, 1)
      assert.equal(x.a.stats.cursor, 11)
      x.f.tick(1); x.live(x.a, { sessionId: 'fresh' })
      assert.equal(r.feed().counts.running, 2)
      p.unchanged()
    } finally { await p.finish(); assert.equal(x.control.open, 0) }
  })
})

test('permanent late rejection or failed unsubscribe discards intent and does not retry cleanup', async t => {
  for (const mode of ['permission', 'cleanup']) await t.test(mode, async () => {
    const p = await pausedReattach(), { x, r } = p
    try {
      await p.fire()
      if (mode === 'permission') {
        p.sub.reject(contractError('PERMISSION_DENIED'))
        await until(() => line(r).reason === 'PERMISSION_DENIED')
      } else {
        p.sub.resolve(); await until(() => p.counts().closes === 1)
        await delay(100) // The unsubscribe wrapper has returned TIMEOUT; actual cleanup fails later.
        p.disposal.reject(contractError('CONFLICT'))
        await until(() => line(r).cleanupReason === 'CONFLICT')
      }
      await x.f.settle()
      assert.equal(x.f.tasks.size, 0)
      assert.equal(p.late(), false)
      assert.equal(p.counts().closes, mode === 'cleanup' ? 1 : 0)
      assert.equal(line(r).revokePending, mode === 'cleanup')
      p.unchanged()
    } finally { await p.finish() }
  })
})

test('revoke or stop invalidates the same retry epoch during late subscribe and during late disposal', async t => {
  for (const method of ['revoke', 'stop']) for (const phase of ['subscribe', 'dispose']) await t.test(`${method} during ${phase}`, async () => {
    const p = await pausedReattach(), { x, r } = p
    try {
      await p.fire()
      if (phase === 'dispose') { p.sub.resolve(); await until(() => p.counts().closes === 1) }
      if (method === 'stop') await r.stop()
      else {
        assert.equal((await r.revoke(src)).revokePending, true) // Physical cleanup is not yet proven.
      }
      p.sub.resolve(); p.disposal.resolve()
      await until(() => p.counts().closes === 1 && x.control.open === 0)
      await x.f.settle()
      assert.equal(p.late(), false)
      assert.equal(x.f.tasks.size, 0)
      p.unchanged()
      if (method === 'revoke') assert.equal((await r.revoke(src)).authorized, false)
    } finally { await p.finish() }
  })
})

test('late cleanup cannot carry an old grant past scope or version drift', async t => {
  for (const [name, drift, reason] of [
    ['scope', x => { x.control.reads = ['/fixture/not-approved'] }, 'NOT_AUTHORIZED'],
    ['version', x => { x.a.version = 'fixture-2' }, 'VERSION_CHANGED'],
  ]) await t.test(name, async () => {
    const p = await pausedReattach(), { x, r } = p
    try {
      await p.fire()
      p.sub.resolve(); await until(() => p.counts().closes === 1)
      drift(x)
      p.disposal.resolve(); await until(() => x.f.tasks.size === 1)
      await x.f.fire()
      assert.equal(line(r).reason, reason)
      assert.equal(x.f.tasks.size, 0)
      assert.equal(p.counts().calls, 1)
      assert.equal(x.control.open, 0)
      p.unchanged()
    } finally { await p.finish() }
  })
})

test('a linked subscription whose unsubscribe times out does not overlap a retry', async () => {
  const x = fixture({ timeoutMs: 65 }), r = x.runtime(), cleanup = deferred()
  const original = x.a.subscribe
  let closes = 0
  x.a.subscribe = function (...args) {
    const s = original.apply(this, args)
    return { async unsubscribe() { closes++; await cleanup.promise; s.unsubscribe() } }
  }
  try {
    await x.authorize(r); x.live(x.a, { cursor: 3 })
    const oldEmit = x.a.emit
    x.a.disconnect('OFFLINE')
    await until(() => line(r).reason === 'OFFLINE' && line(r).cleanupReason === 'TIMEOUT')
    assert.equal(x.control.open, 1)
    assert.equal(x.f.tasks.size, 0)
    assert.equal(oldEmit({ kind: 'session', state: 'done', sessionId: 'late', root: true, ts: x.f.now() }, { replay: false }), false)
    cleanup.resolve(); await until(() => x.f.tasks.size === 1)
    assert.equal(closes, 1)
    assert.equal(x.control.open, 0)
    assert.equal(line(r).revokePending, false)
    x.a.subscribe = original
    await x.f.fire()
    assert.equal(line(r).state, 'connected')
    assert.equal(x.a.stats.cursor, 3)
    assert.equal(x.control.max, 1)
    assert.equal(x.f.tasks.size, 0)
  } finally { cleanup.resolve(); await r.stop() }
})

test('retry intent at the twelfth attachment timeout cannot create a thirteenth attempt', async () => {
  const p = await pausedReattach(), { x, r } = p
  try {
    x.control.offline = true
    for (let i = 0; i < 11; i++) await x.f.fire()
    x.control.offline = false
    await p.fire()
    p.sub.resolve(); p.disposal.resolve()
    await until(() => p.counts().closes === 1 && x.control.open === 0)
    await x.f.settle()
    assert.equal(p.late(), false)
    assert.deepEqual(x.f.delays, [1000, 2000, 4000, 8000, 16000, ...Array(7).fill(30000)])
    assert.equal(x.f.tasks.size, 0)
    assert.equal(line(r).reason, 'TIMEOUT')
    p.unchanged()
  } finally { await p.finish() }
})

test('bounded repeated outage stops after twelve attempts without persisting or invoking apply', async () => {
  const x = fixture(), r = x.runtime()
  try {
    await x.authorize(r)
    x.control.offline = true; x.a.disconnect('OFFLINE'); await x.f.settle()
    for (let i = 0; i < 12; i++) await x.f.fire()
    assert.equal(x.f.tasks.size, 0)
    assert.equal(x.f.delays.at(-1), 30_000)
    assert.equal(x.control.starts, 1)
    assert.equal(x.a.stats.applied, 1)
    assert.equal(line(r).reason, 'OFFLINE')
  } finally { await r.stop() }
})
