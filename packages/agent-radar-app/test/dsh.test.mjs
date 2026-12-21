import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { chmod, link, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import { createStandaloneProjection } from '../../radar-core/src/standalone-projection.js'
import { planOf, scopeOf } from '../src/contract.js'
import { createRuntime, memoryConsentStore } from '../src/runtime.js'
import { createDshAdapter, DSH_STALE_MS, parseListenerPids } from '../src/providers/dsh.js'
import { clickTarget } from './fixtures/providers.mjs'
import { select, sourceFixture, rootFixture } from './fixtures/providers.mjs'

const good = 'a'.repeat(64), replaced = 'b'.repeat(64)
const row = (rows) => rows.find(x => x.src === 'dsh')
const own = { kind: 'session', agent: 'dsh', status: 'running', runningBy: 'turn', id: 'same-provider-id', title: '检查夜间备份' }
const second = { ...own, id: 'second-provider-id', title: 'Review release notes 🚀', runningBy: 'team' }
const probe = () => ({ installed: true, running: true, version: 'fixture' })
async function until(fn) {
  for (let i = 0; i < 150; i++) { if (fn()) return; await wait(10) }
  assert.fail('condition was not observed')
}
async function setup(t, { store } = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-radar-test-')))
  const requests = [], events = [], notices = []
  let identity = good, trustedSource = 'sessionController', port, redirect = false, failure = false, emittedAt = Date.now()
  let rows = [own, { ...own, kind: 'run', id: 'not-root', title: 'excluded run' },
    { ...own, agent: 'codex', id: 'other-source', title: 'excluded source' },
    { ...own, parentId: 'root', id: 'child', title: 'excluded child' },
    { ...own, status: 'done', id: 'not-explicit-terminal', title: 'excluded terminal' },
    { ...own, runningBy: undefined, id: 'missing-evidence', title: 'excluded unproven' },
    { ...own, title: 'excluded duplicate' }]
  const server = createServer((req, res) => {
    requests.push({ method: req.method, path: req.url, auth: req.headers.authorization, cookie: req.headers.cookie })
    if (failure) { req.socket.destroy(); return }
    if (redirect) { res.writeHead(302, { location: `http://127.0.0.1:${port}/x-radar/never-follow` }).end(); return }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, eventModel: '1.0.0',
      generatedAt: new Date(++emittedAt).toISOString(), dsh: { port, url: `http://127.0.0.1:${port}` },
      sources: { sessions: trustedSource }, items: rows }))
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  port = server.address().port
  const descriptor = { url: `http://127.0.0.1:${port}/x-radar/radar`, port, host: String(port), updatedAt: emittedAt }
  const path = join(dir, String(port), 'radar-url.json')
  await mkdir(join(dir, String(port)))
  await writeFile(path, JSON.stringify(descriptor))
  const dsh = createDshAdapter({ hostsDirectory: dir, installedProbe: probe, pollMs: 30,
    listenerProbe: (p) => {
      if (identity instanceof Error) throw identity
      if (identity === 'no-listener') return { noListener: true }
      return p === port && identity ? { identity } : null
    } })
  const cc = sourceFixture('claude-code')
  const core = createStandaloneProjection({ ttlBySource: { dsh: { staleMs: DSH_STALE_MS } } })
  const runtime = createRuntime({ adapters: [dsh, cc], store, projection: { ...core,
    ingest(e, m) { events.push([e, m]); return core.ingest(e, m) } }, onNotifications: (batch) => notices.push(...batch) })
  t.after(async () => {
    await runtime.stop()
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections() })
    await rm(dir, { recursive: true, force: true })
  })
  return { runtime, requests, cc, events, notices, path, descriptor, rows,
    identityOf: (value) => { identity = value }, rowsOf: (value) => { rows = value },
    unsupported: () => { trustedSource = 'fallback' }, redirect: () => { redirect = true }, failFetch: () => { failure = true } }
}

test('optional DSH absent never blocks a locally authorized independent source', async (t) => {
  const cc = sourceFixture('claude-code')
  const core = createStandaloneProjection()
  const dsh = createDshAdapter({ installedProbe: () => ({ installed: false }), listenerProbe() { assert.fail('listener checked for absent app') } })
  const runtime = createRuntime({ adapters: [dsh, cc], projection: core })
  t.after(runtime.stop)
  const rows = await runtime.start()
  assert.equal(row(rows).state, 'not-installed')
  await runtime.connect([select(rows, cc.id)])
  cc.emit({ ...rootFixture, root: true, ts: Date.now() }, { replay: false })
  assert.deepEqual(runtime.feed().items.map(r => r.src), ['claude-code'])
})

test('two native-root titles reach the feed after a quiet baseline via the same read-only endpoint', async (t) => {
  const f = await setup(t)
  f.rowsOf([...f.rows, second])
  const originals = await readFile(f.path, 'utf8')
  const rows = await f.runtime.start()
  assert.deepEqual(f.requests, [])
  assert.deepEqual(row(rows).plan.reads, [f.path])
  assert.deepEqual(row(rows).plan.writes, [])
  assert.deepEqual(row(rows).plan.dialogs, [])
  assert.equal(row(await f.runtime.connect([select(rows, 'dsh')])).state, 'connected')
  assert.deepEqual(f.events.map(([event, meta]) => [event.title, meta.replay]), [[own.title, true], [second.title, true]])
  assert.equal(f.runtime.feed().items.length, 0)
  await until(() => f.runtime.feed().counts.running === 2)
  const dshItems = f.runtime.feed().items
  assert.deepEqual(dshItems.map(r => r.title).sort(), [own.title, second.title].sort())
  assert.equal(new Set(dshItems.map(r => r.ref)).size, 2)
  assert.ok(dshItems.every(r => r.src === 'dsh' && /^[a-f\d]{64}$/u.test(r.ref) && r.status === 'running' && r.actions.length === 0))
  const refFor = title => dshItems.find(item => item.title === title).ref
  for (const [event, meta] of f.events) if (meta.replay) assert.equal(refFor(event.title), event.sessionId)
  await f.runtime.connect([select(rows, f.cc.id)])
  f.cc.emit({ ...rootFixture, sessionId: own.id, root: true, ts: Date.now() }, { replay: false })
  assert.deepEqual(f.runtime.feed().items.map(r => r.src).sort(), ['claude-code', 'dsh', 'dsh'])
  const dshEvents = f.events.filter(([event]) => event.src === 'dsh')
  assert.doesNotMatch(JSON.stringify([dshEvents, dshItems]), /same-provider-id|second-provider-id|excluded |not-root|other-source|not-explicit-terminal|missing-evidence/)
  assert.ok(dshEvents.every(([event]) => event.root && event.state === 'running'))
  await assert.rejects(f.runtime.invoke('dsh', 'resume', dshItems[0].ref,clickTarget(dshItems[0])), { code: 'ACTION_UNAVAILABLE' })
  const polls = f.requests.length
  f.rowsOf([])
  await until(() => f.requests.length > polls)
  await until(() => f.requests.length > polls + 1)
  assert.equal(f.runtime.feed().counts.running, 3, 'partial HTTP omission is not a withdrawal')
  assert.equal(f.runtime.feed().counts.doneUnread, 0)
  assert.deepEqual(f.notices, [])
  assert.ok(f.requests.every(r => r.method === 'GET' && r.path === '/x-radar/radar' && !r.auth && !r.cookie))
  assert.equal((await f.runtime.revoke('dsh')).authorized, false)
  assert.deepEqual(f.runtime.feed().items.map(r => [r.src, r.status]), [['claude-code', 'running']])
  assert.equal(f.runtime.feed().counts.running, 1)
  const stopped = f.requests.length
  await wait(80)
  assert.equal(f.requests.length, stopped)
  assert.equal(await readFile(f.path, 'utf8'), originals)
})

test('only the title field is displayed, with an untitled fallback, control stripping, and secret redaction before truncation', async (t) => {
  const f = await setup(t)
  const cases = [
    [undefined, '无标题'],
    [42, '无标题'],
    [' \u001b[1m\u0000\u200f\ud800\n ', '无标题'],
    ['untitled-id-3', '无标题'], // The old feed can use the session ID as a fallback title.
    ['Session untitled-id-4', '无标题'],
    ['\u001b[1m发布\u001b[0m\u202e\n计划\t🚀\u0000', '发布 计划 🚀'],
    ['Review Bearer very-secret-token and sk-fixture123', 'Review Bearer <redacted> and <redacted>'],
    [`${'稿'.repeat(159)}🚀后`, `${'稿'.repeat(159)}🚀`],
    [`${'稿'.repeat(149)} sk-long-secret-token-that-crosses-the-limit`, `${'稿'.repeat(149)} <redacted>`],
  ]
  f.rowsOf(cases.map(([title], index) => ({ ...own, id: `untitled-id-${index}`, title,
    goal: 'not a title', children: [{ title: 'nested title' }], detail: 'not conversation contents' })))
  const rows = await f.runtime.start()
  await f.runtime.connect([select(rows, 'dsh')])
  await until(() => f.runtime.feed().counts.running === cases.length)
  const expected = cases.map(([, title]) => title).sort()
  const items = f.runtime.feed().items
  assert.deepEqual(items.map(item => item.title).sort(), expected)
  assert.deepEqual(f.events.filter(([, meta]) => meta.replay).map(([event]) => event.title).sort(), expected)
  assert.doesNotMatch(JSON.stringify([f.events, items]), /very-secret-token|sk-fixture123|sk-long-secret-token|untitled-id-|not a title|nested title|not conversation contents/)
  assert.deepEqual(f.notices, [])
})

test('a stored status-only grant cannot fetch until the new title scope is explicitly accepted', async (t) => {
  const store = memoryConsentStore()
  const f = await setup(t, { store })
  const legacyPlan = planOf('dsh', { reads: [f.path], writes: [], dialogs: [], risks: [
    `仅访问已验证的回环雷达 ${f.descriptor.url}，宿主身份 ${good}。不会跟随其他宿主或非回环地址。`,
    '只接收明确活动的 DSH 顶层会话，不读取内容或凭据，不承诺等待、终态或内联操作。既有 DSH 服务可能自行维护其雷达缓存与账本。',
  ] }, 'fixture')
  const legacyGrant = { status: 'active', scope: { ...scopeOf(legacyPlan), version: 'fixture' }, contribs: [] }
  store.save('dsh', legacyGrant)

  const rows = await f.runtime.start()
  assert.equal(row(rows).reason, 'NOT_AUTHORIZED')
  const preview = row(await f.runtime.discover())
  assert.equal(preview.reason, 'NOT_AUTHORIZED')
  assert.deepEqual(preview.plan.reads, legacyPlan.reads)
  assert.deepEqual(preview.plan.writes, legacyPlan.writes)
  assert.deepEqual(preview.plan.dialogs, legacyPlan.dialogs)
  assert.match(preview.plan.risks.find(risk => !legacyPlan.risks.includes(risk)), /只读雷达接口.*会话标题.*显示.*私人信息/)
  assert.equal(row(await f.runtime.connect([{ src: 'dsh', planId: legacyPlan.planId, allow: true }])).reason, 'PLAN_EXPIRED')
  assert.equal(row(await f.runtime.connect([select(rows, 'dsh', false)])).state, 'detected')
  assert.deepEqual(store.load().dsh, legacyGrant)
  assert.deepEqual(f.requests, [])
  assert.deepEqual(f.events, [])
  assert.deepEqual(f.runtime.feed().items, [])

  assert.equal(row(await f.runtime.connect([select(rows, 'dsh')])).state, 'connected')
  await until(() => f.runtime.feed().counts.running === 1)
  assert.equal(row(f.runtime.feed().items).title, own.title)
  assert.deepEqual(store.load().dsh.scope.risks, preview.plan.risks)
  assert.ok(!JSON.stringify(store.load()).includes(own.title))
})

test('unknown listener, non-loopback descriptor, and identity drift refuse before fetch; changed peer is not auto-authorized', async (t) => {
  const f = await setup(t)
  f.identityOf(null)
  assert.equal(row(await f.runtime.start()).state, 'unsupported')
  f.identityOf('no-listener')
  assert.equal(row(await f.runtime.discover()).reason, 'OFFLINE')
  const ambiguous = f.descriptor.port === 65535 ? 65534 : f.descriptor.port + 1
  const other = join(f.path, '..', '..', String(ambiguous))
  await mkdir(other)
  await writeFile(join(other, 'radar-url.json'), JSON.stringify({ ...f.descriptor, port: ambiguous,
    host: String(ambiguous), url: `http://127.0.0.1:${ambiguous}/x-radar/radar` }))
  assert.equal(row(await f.runtime.discover()).reason, 'UNSUPPORTED')
  await rm(other, { recursive: true })
  f.identityOf(Object.assign(new Error('fixture process check timed out'), { code: 'TIMEOUT' }))
  assert.equal(row(await f.runtime.discover()).reason, 'UNSUPPORTED')
  f.identityOf(Object.assign(new Error('fixture process check denied'), { code: 'EPERM' }))
  assert.equal(row(await f.runtime.discover()).reason, 'PERMISSION_DENIED')
  f.identityOf(good)
  await writeFile(f.path, JSON.stringify({ ...f.descriptor, url: 'https://untrusted.invalid/x-radar/radar' }))
  assert.equal(row(await f.runtime.discover()).state, 'unsupported')
  assert.deepEqual(f.requests, [])
  await writeFile(f.path, JSON.stringify(f.descriptor))
  const before = select(await f.runtime.discover(), 'dsh')
  f.identityOf(replaced)
  assert.equal(row(await f.runtime.connect([before])).reason, 'CONFIG_DRIFT')
  assert.deepEqual(f.requests, [])
  await f.runtime.connect([select(f.runtime.diagnostics(), 'dsh')])
  await until(() => f.runtime.feed().counts.running === 1)
  f.identityOf(good)
  await until(() => row(f.runtime.diagnostics()).reason === 'NOT_AUTHORIZED')
  const stopped = f.requests.length
  assert.equal(row(await f.runtime.discover()).reason, 'NOT_AUTHORIZED')
  assert.equal(f.requests.length, stopped)
  assert.equal(f.runtime.feed().items[0]?.status, 'stale')
})

test('generic transport failure with a remaining verified listener is not a zero-listener outage', async (t) => {
  const f = await setup(t)
  const rows = await f.runtime.start()
  assert.equal(row(await f.runtime.connect([select(rows, 'dsh')])).state, 'connected')
  await until(() => f.runtime.feed().counts.running === 1)
  f.failFetch()
  await until(() => row(f.runtime.diagnostics()).reason === 'ADAPTER_ERROR')
  assert.equal(f.runtime.feed().items[0]?.status, 'stale')
  assert.deepEqual(f.notices, [])
})

test('old fallback feed and redirects cannot promote root or follow another URL', async (t) => {
  const f = await setup(t)
  f.unsupported()
  const rows = await f.runtime.start()
  const fallback = row(await f.runtime.connect([select(rows, 'dsh')]))
  assert.equal(fallback.reason, 'UNSUPPORTED')
  assert.equal(fallback.authorized, false)
  assert.equal(fallback.revokePending, false)
  assert.deepEqual(f.events, [])
  assert.equal(f.requests.length, 1)
  f.redirect()
  const preview = await f.runtime.discover()
  assert.equal(row(preview).reason, 'NOT_AUTHORIZED')
  assert.equal(f.requests.length, 1)
  const rejected = row(await f.runtime.connect([select(preview, 'dsh')]))
  assert.equal(rejected.reason, 'UNSUPPORTED')
  assert.equal(rejected.authorized, false)
  assert.equal(f.requests.length, 2)
  assert.ok(f.requests.every(r => r.path === '/x-radar/radar'))
  assert.deepEqual(f.events, [])
})

async function hostDirectory(t, ports) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-hosts-')))
  for (const { port, updatedAt } of ports) {
    await mkdir(join(root, String(port)))
    await writeFile(join(root, String(port), 'radar-url.json'), JSON.stringify({ url: `http://127.0.0.1:${port}/x-radar/radar`,
      port, host: String(port), updatedAt }))
  }
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

test('39 host directories select the newest updatedAt descriptor instead of refusing by count', async (t) => {
  const ports = Array.from({ length: 39 }, (_, i) => ({ port: 51000 + i, updatedAt: 1_000 + i }))
  const root = await hostDirectory(t, ports)
  const newest = ports.at(-1)
  const probed = []
  const dsh = createDshAdapter({ hostsDirectory: root, installedProbe: probe,
    fetchFeed() { assert.fail('HTTP before authorization') },
    listenerProbe(port) { probed.push(port); return port === newest.port ? { identity: good } : null } })
  const plan = await dsh.plan({ signal: new AbortController().signal })
  assert.deepEqual(probed, [newest.port])
  assert.equal(plan.reads[0], join(root, String(newest.port), 'radar-url.json'))
  assert.deepEqual(plan.writes, [])
})

test('a candidate without a listener yields to the next newest host, still without HTTP', async (t) => {
  const ports = Array.from({ length: 39 }, (_, i) => ({ port: 51200 + i, updatedAt: 2_000 + i }))
  const root = await hostDirectory(t, ports)
  const [older, newest] = [ports.at(-2), ports.at(-1)]
  const probed = []
  const dsh = createDshAdapter({ hostsDirectory: root, installedProbe: probe,
    fetchFeed() { assert.fail('HTTP before authorization') },
    listenerProbe(port) { probed.push(port)
      if (port === newest.port) return { noListener: true }
      return port === older.port ? { identity: good } : null } })
  const plan = await dsh.plan({ signal: new AbortController().signal })
  assert.deepEqual(probed, [newest.port, older.port])
  assert.equal(plan.reads[0], join(root, String(older.port), 'radar-url.json'))
})

test('lsof -Fp field rows keep the p PID and ignore f/t/n rows; malformed input stays unreadable', () => {
  assert.equal(parseListenerPids('p99937\nf27\n'), '99937')
  assert.equal(parseListenerPids('p99937\nf27\ntIPv4\nn127.0.0.1:52412\n'), '99937')
  assert.equal(parseListenerPids('p99937\n'), '99937')
  assert.equal(parseListenerPids('f27\n'), null)
  assert.equal(parseListenerPids('p\n'), null)
  assert.equal(parseListenerPids('px1\n'), null)
  assert.equal(parseListenerPids('p99937\np99938\n'), null)
  assert.equal(parseListenerPids(''), null)
})

test('host resolution and plan perform zero HTTP before explicit authorization', async (t) => {
  const requests = []
  let port
  const server = createServer((req, res) => {
    requests.push({ method: req.method, path: req.url })
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, eventModel: '1.0.0',
      generatedAt: new Date().toISOString(), dsh: { port, url: `http://127.0.0.1:${port}` },
      sources: { sessions: 'sessionController' }, items: [] }))
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  port = server.address().port
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
  const root = await hostDirectory(t, [{ port, updatedAt: Date.now() }])
  const dsh = createDshAdapter({ hostsDirectory: root, installedProbe: probe, pollMs: 20,
    listenerProbe: () => ({ identity: good }) })
  const signal = new AbortController().signal
  const plan = await dsh.plan({ signal })
  assert.equal(requests.length, 0)
  assert.throws(() => dsh.apply({ ...plan, risks: plan.risks.slice(0, -1) }, { allow: true, src: 'dsh' }, { signal }), { code: 'NOT_AUTHORIZED' })
  assert.deepEqual(dsh.apply(plan, { allow: true, src: 'dsh' }, { signal }), [])
  assert.equal(requests.length, 0)
  const abort = new AbortController()
  const sub = await dsh.subscribe(undefined, () => {}, { signal: abort.signal, disconnect() {} })
  await until(() => requests.length >= 1)
  abort.abort()
  await sub.unsubscribe()
  assert.ok(requests.every(r => r.method === 'GET' && r.path === '/x-radar/radar'))
})

const fileMode = 'active-roots-v1'
const fileRow = { ...own, id: good, title: '常规备份' }
async function fileFixture(t, { store = memoryConsentStore() } = {}) {
  const port = 51300
  const root = await hostDirectory(t, [{ port, updatedAt: 10 }])
  const descriptor = join(root, String(port), 'radar-url.json'), snapshot = join(dirname(descriptor), `${fileMode}.json`)
  const original = JSON.parse(await readFile(descriptor, 'utf8'))
  const events = [], notices = [], requests = [], feeds = []
  let identity = good, clock = Date.now(), readsOfListener = 0
  const adapter = createDshAdapter({ hostsDirectory: root, installedProbe: probe, now: () => clock, pollMs: 25,
    listenerProbe(p) { readsOfListener++; if (identity instanceof Error) throw identity
      return p === port ? (identity === null ? { noListener: true } : { identity }) : { identity: replaced } },
    fetchFeed(url) { requests.push(url); throw Error('HTTP forbidden in file fixture') } })
  const projection = createStandaloneProjection({ now: () => clock })
  const cc = sourceFixture('claude-code')
  const runtime = createRuntime({ adapters: [adapter, cc], store, now: () => clock, onFeed: feed => feeds.push(feed),
    projection: { ...projection, replaceDshRoots(batch, meta) {
      for (const event of batch) events.push([event, meta])
      return projection.replaceDshRoots(batch, meta)
    } },
    onNotifications: batch => notices.push(...batch) })
  t.after(runtime.stop)
  async function declare(transport) {
    await writeFile(descriptor, JSON.stringify(transport === undefined ? original : { ...original, standaloneFeed: transport }))
  }
  function body(extra = {}) {
    return { ok: true, eventModel: '1.0.0', generatedAt: new Date(clock).toISOString(), dsh: { port, url: `http://127.0.0.1:${port}` },
      sources: { sessions: 'sessionController' }, items: [fileRow], ...extra }
  }
  async function publish(extra, mode = 0o600) {
    const tmp = `${snapshot}.tmp`
    await writeFile(tmp, JSON.stringify(body(extra)), { mode })
    await rename(tmp, snapshot)
  }
  await declare(fileMode)
  return { runtime, root, store, descriptor, snapshot, original, requests, events, notices, feeds, cc, declare, publish, body,
    tick: (ms = 100) => { clock += ms }, listenerReads: () => readsOfListener, identityOf: (v) => { identity = v } }
}

test('one DSH probe timeout does not zero another connected view; valid empty is immediate', async t => {
  const f = await fileFixture(t)
  await f.publish()
  const rows = await f.runtime.start()
  await f.runtime.connect([select(rows, 'claude-code'), select(rows, 'dsh')])
  assert.equal(f.runtime.feed().counts.running, 1)
  f.feeds.length = 0
  const start = f.listenerReads()
  f.identityOf(Object.assign(Error(), { code: 'TIMEOUT' }))
  await until(() => f.listenerReads() > start)
  f.identityOf(good); f.tick(); await f.publish()
  await until(() => f.events.length >= 2)
  assert.ok(f.feeds.every(x => x.counts.running === 1))
  f.tick(); await f.publish({ items: [] })
  await until(() => f.runtime.feed().counts.running === 0)
  assert.deepEqual(f.notices, [])
})

test('the new file scope requires explicit consent, emits only running roots, and stops reading on revoke', async (t) => {
  const f = await fileFixture(t)
  // Reproduce a valid existing legacy HTTP grant (including title permission).
  await f.declare(undefined)
  const old = createDshAdapter({ hostsDirectory: f.root, installedProbe: probe, listenerProbe: () => ({ identity: good }) })
  const legacy = planOf('dsh', await old.plan({ signal: new AbortController().signal }), 'fixture')
  const grant = { status: 'active', scope: { ...scopeOf(legacy), version: 'fixture' }, contribs: [] }
  f.store.save('dsh', grant)
  await f.declare(fileMode)
  await f.publish({}, 0o644) // An unauthorized snapshot must not be opened or even checked for mode.
  const rows = await f.runtime.start()
  const preview = row(rows)
  assert.equal(preview.reason, 'NOT_AUTHORIZED')
  assert.deepEqual(preview.plan.reads, [f.descriptor, f.snapshot])
  assert.deepEqual(preview.plan.writes, [])
  assert.match(preview.plan.risks.join(' '), /新增只读范围.*active-roots-v1\.json.*不访问 HTTP/u)
  assert.equal(row(await f.runtime.connect([{ src: 'dsh', planId: legacy.planId, allow: true }])).reason, 'PLAN_EXPIRED')
  await f.runtime.connect([select(rows, 'dsh', false)])
  assert.deepEqual(f.store.load().dsh, grant)
  assert.deepEqual(f.events, [])
  assert.deepEqual(f.requests, [])
  await chmod(f.snapshot, 0o600)
  assert.equal(row(await f.runtime.connect([select(rows, 'dsh')])).state, 'connected')
  assert.deepEqual(f.events.map(([e, m]) => [e.title, e.state, e.root, m.replay]), [[fileRow.title, 'running', true, true]])
  assert.equal(f.runtime.feed().counts.running, 1, 'a fresh complete first snapshot is current, not an event replay')
  f.tick()
  await f.publish({ items: [{ ...fileRow, title: '回顾 Bearer fake-private-token', runningBy: 'children' }] })
  await until(() => f.runtime.feed().items[0]?.runningBy === 'children')
  assert.equal(f.runtime.feed().counts.running, 1)
  const [item] = f.runtime.feed().items
  assert.equal(item.title, '回顾 Bearer <redacted>')
  assert.match(item.ref, /^[a-f\d]{64}$/u)
  assert.notEqual(item.ref, fileRow.id)
  assert.deepEqual(item.actions, [])
  await assert.rejects(f.runtime.invoke('dsh', 'open', item.ref,clickTarget(item)), { code: 'ACTION_UNAVAILABLE' })
  assert.equal((await f.runtime.revoke('dsh')).authorized, false)
  assert.deepEqual(f.runtime.feed().items, [])
  assert.deepEqual(f.feeds.at(-1).items, [], 'the UI must receive the withdrawal, not a stale title')
  assert.equal(f.store.load().dsh, undefined)
  const stopped = [f.listenerReads(), f.events.length]
  f.tick(); await f.publish()
  await wait(90)
  assert.deepEqual([f.listenerReads(), f.events.length], stopped)
  assert.deepEqual(f.notices, [])
  assert.deepEqual(f.requests, [])
})

test('complete DSH snapshots replace the entire set once, including empty, without touching other sources or inventing results', async (t) => {
  const f = await fileFixture(t)
  await f.publish({ items: [] })
  const rows = await f.runtime.start()
  await f.runtime.connect([select(rows, 'dsh'), select(rows, f.cc.id)])
  f.cc.emit({ ...rootFixture, root: true, ts: Date.now() }, { replay: false })
  const b = { ...fileRow, id: replaced, title: fileRow.title, runningBy: 'team' }
  const c = { ...fileRow, id: 'c'.repeat(64), runningBy: 'job' }
  for (const items of [[fileRow, b], [c], [], [b]]) {
    f.feeds.length = 0
    f.tick()
    await f.publish({ items })
    await until(() => f.feeds.length > 0)
    assert.deepEqual(f.feeds.map(x => x.counts.running), [items.length + 1])
    const feed = f.runtime.feed()
    assert.equal(feed.items.length, items.length + 1)
    assert.equal(feed.items.filter(x => x.src === f.cc.id).length, 1)
    assert.deepEqual(feed.items.filter(x => x.src === 'dsh').map(x => x.runningBy).sort(), items.map(x => x.runningBy).sort())
    assert.equal(feed.counts.doneUnread + feed.counts.failed, 0)
  }
  assert.deepEqual(f.notices, [])
  assert.deepEqual(f.requests, [])
})

test('an invalid complete batch preserves the last observation as stale, never as a verified empty set', async (t) => {
  const f = await fileFixture(t)
  await f.publish({ items: [] })
  const rows = await f.runtime.start()
  await f.runtime.connect([select(rows, 'dsh')])
  assert.equal(f.feeds.length, 1)
  f.tick(); await f.publish()
  await until(() => f.runtime.feed().counts.running === 1)
  const previous = f.runtime.feed().items[0]
  f.tick(); await f.publish({ items: [{ ...fileRow, id: replaced }, { ...fileRow, runningBy: 'unknown' }] })
  await until(() => row(f.runtime.diagnostics()).reason === 'UNSUPPORTED')
  const { runningBy, ...retained } = previous
  assert.equal(runningBy, fileRow.runningBy)
  assert.deepEqual(f.runtime.feed().items, [{ ...retained, status: 'stale' }])
  assert.equal(f.runtime.feed().counts.running, 0)
  assert.deepEqual(f.notices, [])
  assert.deepEqual(f.requests, [])
})

test('file snapshots reject unsafe modes, symlinks, hardlinks, oversize, stale or extra schema before emitting', async (t) => {
  const rejected = {
    'mode 0644': ['PERMISSION_DENIED', f => f.publish({}, 0o644)],
    symlink: ['PERMISSION_DENIED', async f => { const target = join(f.root, 'outside'); await writeFile(target, 'not a feed', { mode: 0o600 }); await symlink(target, f.snapshot) }],
    hardlink: ['PERMISSION_DENIED', async f => { const target = join(f.root, 'outside'); await writeFile(target, 'not a feed', { mode: 0o600 }); await link(target, f.snapshot) }],
    'not a regular file': ['PERMISSION_DENIED', f => mkdir(f.snapshot, { mode: 0o700 })],
    missing: ['OFFLINE', async () => {}],
    oversize: ['UNSUPPORTED', f => f.publish({ items: [{ ...fileRow, title: 'x'.repeat(1_048_576) }] })],
    expired: ['OFFLINE', async f => { await f.publish(); f.tick(30_001) }],
    'future timestamp': ['UNSUPPORTED', f => f.publish({ generatedAt: new Date(Date.now() + 45_000).toISOString() })],
    'locale timestamp': ['UNSUPPORTED', f => f.publish({ generatedAt: new Date().toString() })],
    'invalid calendar': ['UNSUPPORTED', f => f.publish({ generatedAt: '2026-11-31T10:00:00Z' })],
    'wrong host': ['UNSUPPORTED', f => f.publish({ dsh: { port: f.original.port, url: 'http://127.0.0.1:2' } })],
    'wrong source': ['UNSUPPORTED', f => f.publish({ sources: { sessions: 'fallback' } })],
    'wrong event model': ['UNSUPPORTED', f => f.publish({ eventModel: '2.0.0' })],
    'non-digest id': ['UNSUPPORTED', f => f.publish({ items: [{ ...fileRow, id: 'raw-session-id' }] })],
    'duplicate digest': ['UNSUPPORTED', f => f.publish({ items: [fileRow, fileRow] })],
    'extra row fields': ['UNSUPPORTED', f => f.publish({ items: [fileRow, { ...fileRow, id: replaced, parentId: good, detail: 'private' }] })],
    'extra top-level fields': ['UNSUPPORTED', f => f.publish({ transcript: 'private' })],
  }
  for (const [label, [reason, prepare]] of Object.entries(rejected)) await t.test(label, async (t) => {
    const f = await fileFixture(t)
    await prepare(f)
    const rows = await f.runtime.start()
    assert.ok(row(rows).plan, 'preview must not touch the snapshot')
    const result = row(await f.runtime.connect([select(rows, 'dsh')]))
    assert.equal(result.reason, reason)
    assert.equal(result.authorized, false)
    assert.deepEqual(f.events, [])
    assert.deepEqual(f.requests, [])
  })
})

test('a declared file feed disconnects on mode/identity/data drift and never falls back to HTTP', async (t) => {
  for (const [label, reason, change] of [
    ['remove declaration', 'NOT_AUTHORIZED', f => f.declare(undefined)],
    ['swap to unknown declaration', 'UNSUPPORTED', f => f.declare('active-roots-v2')],
    ['swap listener', 'NOT_AUTHORIZED', f => f.identityOf(replaced)],
    ['become stale', 'OFFLINE', f => f.tick(31_000)],
    ['roll back timestamp', 'UNSUPPORTED', async f => { f.tick(-1_000); await f.publish() }],
    ['lose private mode', 'PERMISSION_DENIED', f => chmod(f.snapshot, 0o640)],
  ]) await t.test(label, async (t) => {
    const f = await fileFixture(t)
    await f.publish()
    const rows = await f.runtime.start()
    assert.equal(row(await f.runtime.connect([select(rows, 'dsh')])).state, 'connected')
    await change(f)
    await until(() => row(f.runtime.diagnostics()).reason === reason)
    assert.deepEqual(f.requests, [])
    await f.runtime.discover()
    assert.deepEqual(f.requests, [])
  })
})

test('an intermittent DSH publisher resumes without rediscovery or another grant, even with an unchanged fresh snapshot', async t => {
  const f = await fileFixture(t)
  await f.publish()
  const rows = await f.runtime.start()
  await f.runtime.connect([select(rows, 'dsh')])
  const old = f.store.load()
  assert.equal(f.runtime.feed().counts.running, 1)
  await rm(f.snapshot)
  await until(() => row(f.runtime.diagnostics()).reason === 'OFFLINE')
  await f.publish()
  await until(() => f.runtime.feed().counts.running === 1)
  assert.deepEqual(f.store.load(), old)
  assert.deepEqual(f.notices, [])
})

test('DSH completions require separate consent, matching prior root and explicit time, with no replay', async t => {
  const f = await fileFixture(t)
  const raw = 'session-abc', hash = createHash('sha256').update(raw).digest('hex')
  const items = [{ ...fileRow, id: hash }]
  const ledger = join(dirname(f.snapshot), 'radar-sessions.json')
  const finish = async () => {
    f.tick()
    const stamp = Date.parse(f.body().generatedAt)
    const finished = { [raw]: stamp, unrelated: stamp }
    await writeFile(ledger, JSON.stringify({ running: {}, finished, finishedAt: finished, titles: { [raw]: 'private raw title' } }))
    await f.publish({ items: [] })
    await until(() => f.runtime.feed().counts.running === 0)
  }
  await f.publish({ items })
  const rows = await f.runtime.start()
  await f.runtime.connect([select(rows, 'dsh')])
  const p = f.runtime.dshCompletionPreview()
  assert.deepEqual(p.reads, [ledger]); assert.deepEqual(p.writes, [])
  await f.runtime.connect([{ src: 'dsh', planId: p.planId, allow: false }])
  await finish()
  assert.deepEqual(f.notices, [])
  f.tick(); await f.publish({ items }); await until(() => f.runtime.feed().counts.running === 1)
  const plan = f.runtime.dshCompletionPreview()
  const agreed = row(await f.runtime.connect([{ src: 'dsh', planId: plan.planId, allow: true }]))
  assert.equal(agreed.completionEnabled, true)
  await finish()
  assert.equal(f.notices.length, 1)
  assert.equal(f.notices[0].title, fileRow.title)
  assert.equal(f.notices[0].completion.id, f.runtime.feed().items[0].id)
  assert.doesNotMatch(JSON.stringify(f.notices), /private raw title|session-abc/)
  f.feeds.length = 0
  f.tick(); await f.publish({ items: [] }); await until(() => f.feeds.length > 0)
  assert.equal(f.runtime.feed().counts.doneUnread, 1)
  f.tick(); await f.publish({ items }); await until(() => f.runtime.feed().counts.running === 1)
  assert.equal(f.runtime.feed().counts.doneUnread, 0)
  f.tick(); await f.publish({ items: [] }); await until(() => f.runtime.feed().counts.running === 0)
  assert.equal(f.notices.length, 1, 'an old ledger entry cannot complete a later turn')
  await f.runtime.revoke('dsh')
  assert.equal(f.store.load().dsh, undefined)
})

test('a temporarily unreadable finish can pair only in the same authorized activity snapshot', async t => {
  for (const mode of ['same', 'advanced', 'new-turn', 'revoked', 'exhausted']) await t.test(mode, async t => {
    const f = await fileFixture(t), raw = 'fixture-root'
    const items = [{ ...fileRow, id: createHash('sha256').update(raw).digest('hex') }]
    const ledger = join(dirname(f.snapshot), 'radar-sessions.json')
    await f.publish({ items })
    await f.runtime.connect([select(await f.runtime.start(), 'dsh')])
    const { planId } = f.runtime.dshCompletionPreview()
    await f.runtime.connect([{ src: 'dsh', allow: true, planId }])
    f.tick()
    const finished = { [raw]: Date.parse(f.body().generatedAt) }
    await writeFile(ledger, '{')
    await f.publish({ items: [] })
    await until(() => f.runtime.feed().counts.running === 0)
    assert.deepEqual(f.notices, [])
    assert.equal(f.runtime.feed().counts.doneUnread, 0)
    if (mode === 'advanced' || mode === 'new-turn') {
      f.tick(); await f.publish({ items: mode === 'new-turn' ? items : [] })
    }
    if (mode === 'revoked') await f.runtime.revoke('dsh')
    if (mode === 'exhausted') {
      const reads = f.listenerReads()
      await until(() => f.listenerReads() >= reads + 6)
    }
    await writeFile(ledger, JSON.stringify({ running: {}, finished, finishedAt: finished }))
    if (mode !== 'revoked') {
      const reads = f.listenerReads()
      await until(() => f.listenerReads() >= reads + 6)
      assert.equal(row(f.runtime.diagnostics()).state, 'connected')
    }
    assert.equal(f.runtime.feed().counts.running, mode === 'new-turn' ? 1 : 0)
    assert.equal(f.runtime.feed().counts.doneUnread, mode === 'same' ? 1 : 0)
    assert.equal(f.notices.length, mode === 'same' ? 1 : 0)
  })
})

test('pending DSH notices can retry only within the same connected, completed turn', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'radar-delivery-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  for (const mode of ['retry', 'new-turn', 'disconnect', 'expired']) {
    const path = join(dir, mode)
    let time = Date.now()
    const core = createStandaloneProjection({ now: () => time, notificationLedgerPath: path, ttlBySource: { dsh: { doneMs: 100 } } })
    core.setSourceConnected('dsh', true)
    core.setSourceConnected('codex', true)
    const start = () => core.replaceDshRoots([{ sessionId: good, kind: 'session', state: 'running', runningBy: 'turn', root: true, ts: ++time }], { snapshot: time, replay: false })
    assert.ok(start())
    assert.ok(core.replaceDshRoots([], { snapshot: ++time, replay: false, finished: [{ sessionId: good, finishedAt: time }] }))
    await mkdir(path)
    assert.deepEqual(core.drainNotifications(), [], 'failed rename must withhold delivery')
    await rm(path, { recursive: true })
    if (mode === 'new-turn') assert.ok(start())
    if (mode === 'expired') time += 100
    if (mode === 'disconnect') {
      core.setSourceConnected('dsh', false)
      assert.equal(core.snapshot().ok, true)
      assert.deepEqual(core.snapshot().items, [], 'another online source must not keep a disconnected DSH result visible')
    }
    assert.equal(core.drainNotifications().length, mode === 'retry' ? 1 : 0, mode)
    assert.deepEqual(core.drainNotifications(), [])
  }
})

test('a failed completion grant save cannot silently add access on restart', async t => {
  const store = memoryConsentStore()
  const f = await fileFixture(t, { store })
  await f.publish()
  const rows = await f.runtime.start()
  await f.runtime.connect([select(rows, 'dsh')])
  const baseline = store.load(), save = store.save
  store.save = (key, value) => { save(key, value); if (value?.scope?.completion) throw Error('post-write failure') }
  const plan = f.runtime.dshCompletionPreview()
  const result = row(await f.runtime.connect([{ src: 'dsh', planId: plan.planId, allow: true }]))
  assert.equal(result.reason, 'STORAGE_ERROR')
  assert.equal(result.completionEnabled, false)
  assert.equal(result.state, 'connected')
  assert.deepEqual(store.load(), baseline)
  assert.deepEqual(store.loadRecovery(), {})
  store.save = save
  await f.runtime.stop()
  const adapter = createDshAdapter({ hostsDirectory: f.root, installedProbe: probe, listenerProbe: () => ({ identity: good }) })
  const reboot = createRuntime({ adapters: [adapter], store, projection: createStandaloneProjection() })
  t.after(reboot.stop)
  const check = row(await reboot.start())
  assert.equal(check.state, 'connected')
  assert.equal(check.completionEnabled, false)
  assert.equal(reboot.feed().counts.running, 1)
})

test('an ambiguous grant with failed rollback fences the live reader until cleanup', async t => {
  const store = memoryConsentStore(), f = await fileFixture(t, { store })
  await f.publish()
  await f.runtime.connect([select(await f.runtime.start(), 'dsh')])
  const prior = store.load(), save = store.save
  store.save = (key, value) => {
    if (value?.scope?.completion) save(key, value)
    throw Error('storage offline')
  }
  const { planId } = f.runtime.dshCompletionPreview()
  const result = row(await f.runtime.connect([{ src: 'dsh', allow: true, planId }]))
  assert.equal(result.revokePending, true)
  assert.equal(result.completionEnabled, false)
  assert.notEqual(result.state, 'connected')
  assert.equal(f.runtime.feed().counts.running, 0)
  assert.equal(store.loadRecovery().dsh.status, 'pending')
  store.save = save
  await f.runtime.revoke('dsh')
  assert.deepEqual(store.load(), prior)
  assert.equal(row(await f.runtime.discover()).state, 'connected')
  assert.equal(row(f.runtime.diagnostics()).completionEnabled, false)
})

test('unknown declaration or an unavailable declared file host does not offer an older HTTP peer', async (t) => {
  const f = await fileFixture(t)
  const port = f.original.port - 1
  const older = join(f.root, String(port))
  await mkdir(older)
  await writeFile(join(older, 'radar-url.json'), JSON.stringify({ port, host: String(port), url: `http://127.0.0.1:${port}/x-radar/radar`, updatedAt: 1 }))
  await f.declare(null)
  const rows = await f.runtime.start()
  assert.equal(row(rows).reason, 'UNSUPPORTED')
  assert.equal(row(rows).plan, undefined)
  await f.declare(fileMode)
  f.identityOf(null)
  const updated = row(await f.runtime.discover())
  assert.equal(updated.reason, 'OFFLINE')
  assert.equal(updated.plan, undefined)
  assert.deepEqual(f.requests, [])
})

test('adding the declaration to an already attached legacy feed fences its next GET', async (t) => {
  const f = await setup(t)
  const rows = await f.runtime.start()
  assert.equal(row(await f.runtime.connect([select(rows, 'dsh')])).state, 'connected')
  await writeFile(f.path, JSON.stringify({ ...f.descriptor, standaloneFeed: fileMode }))
  await until(() => row(f.runtime.diagnostics()).reason === 'NOT_AUTHORIZED')
  const fetched = f.requests.length
  assert.equal(row(await f.runtime.discover()).reason, 'NOT_AUTHORIZED')
  assert.deepEqual(row(f.runtime.diagnostics()).plan.reads, [f.path, join(dirname(f.path), `${fileMode}.json`)])
  await wait(80)
  assert.equal(f.requests.length, fetched)
})
