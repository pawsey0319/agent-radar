import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import { createStandaloneProjection } from '../../radar-core/src/standalone-projection.js'
import { createRuntime } from '../src/runtime.js'
import { createDshAdapter, DSH_STALE_MS, parseListenerPids } from '../src/providers/dsh.js'
import { select, sourceFixture, rootFixture } from './fixtures/providers.mjs'

const good = 'a'.repeat(64), replaced = 'b'.repeat(64)
const row = (rows) => rows.find(x => x.src === 'dsh')
const own = { kind: 'session', agent: 'dsh', status: 'running', runningBy: 'turn', id: 'same-provider-id', title: 'private DSH title' }
const probe = () => ({ installed: true, running: true, version: 'fixture' })
async function until(fn) {
  for (let i = 0; i < 150; i++) { if (fn()) return; await wait(10) }
  assert.fail('condition was not observed')
}
async function setup(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-radar-test-')))
  const requests = [], events = [], notices = []
  let identity = good, trustedSource = 'sessionController', port, redirect = false, failure = false, emittedAt = Date.now()
  let rows = [own, { ...own, kind: 'run', id: 'not-root' }, { ...own, agent: 'codex', id: 'other-source' },
    { ...own, parentId: 'root', id: 'child' }, { ...own, status: 'done', id: 'not-explicit-terminal' },
    { ...own, status: 'running', runningBy: undefined, id: 'missing-evidence' }, { ...own }]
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
  const runtime = createRuntime({ adapters: [dsh, cc], projection: { ...core,
    ingest(e, m) { events.push([e, m]); return core.ingest(e, m) } }, onNotifications: (batch) => notices.push(...batch) })
  t.after(async () => {
    await runtime.stop()
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections() })
    await rm(dir, { recursive: true, force: true })
  })
  return { runtime, requests, cc, events, notices, path, descriptor,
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

test('documented native-root feed stays read-only, quiet on bootstrap, and cannot turn missing rows into terminal states', async (t) => {
  const f = await setup(t)
  const originals = await readFile(f.path, 'utf8')
  const rows = await f.runtime.start()
  assert.deepEqual(f.requests, [])
  assert.deepEqual(row(rows).plan.writes, [])
  assert.equal(row(await f.runtime.connect([select(rows, 'dsh')])).state, 'connected')
  assert.equal(f.events.length, 1)
  assert.equal(f.events[0][1].replay, true)
  assert.equal(f.runtime.feed().items.length, 0)
  await until(() => f.runtime.feed().counts.running === 1)
  await f.runtime.connect([select(rows, f.cc.id)])
  f.cc.emit({ ...rootFixture, sessionId: own.id, root: true, ts: Date.now() }, { replay: false })
  assert.deepEqual(f.runtime.feed().items.map(r => r.src).sort(), ['claude-code', 'dsh'])
  assert.doesNotMatch(JSON.stringify(f.events), /private DSH title|not-root|other-source|not-explicit-terminal|missing-evidence/)
  assert.ok(f.events.filter(([event]) => event.src === 'dsh').every(([event]) => event.state === 'running'))
  await assert.rejects(f.runtime.invoke('dsh', 'resume', f.runtime.feed().items.find(r => r.src === 'dsh').ref), { code: 'ACTION_UNAVAILABLE' })
  f.rowsOf([])
  await until(() => f.requests.length >= 3)
  assert.equal(f.runtime.feed().counts.doneUnread, 0)
  assert.deepEqual(f.notices, [])
  assert.ok(f.requests.every(r => r.method === 'GET' && r.path === '/x-radar/radar' && !r.auth && !r.cookie))
  assert.equal((await f.runtime.revoke('dsh')).authorized, false)
  assert.equal(f.runtime.feed().items.find(r => r.src === 'dsh')?.status, 'stale')
  const stopped = f.requests.length
  await wait(80)
  assert.equal(f.requests.length, stopped)
  assert.equal(await readFile(f.path, 'utf8'), originals)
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
  assert.deepEqual(dsh.apply(plan, { allow: true, src: 'dsh' }, { signal }), [])
  assert.equal(requests.length, 0)
  const abort = new AbortController()
  const sub = await dsh.subscribe(undefined, () => {}, { signal: abort.signal, disconnect() {} })
  await until(() => requests.length >= 1)
  abort.abort()
  await sub.unsubscribe()
  assert.ok(requests.every(r => r.method === 'GET' && r.path === '/x-radar/radar'))
})
