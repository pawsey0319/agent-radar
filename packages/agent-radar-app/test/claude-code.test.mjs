import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { connect as dial } from 'node:net'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { mkdir, mkdtemp, readFile, lstat, writeFile, realpath, rm, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { events, hookEnvelope, socketName } from '../src/providers/claude-code-hook.js'
import { createClaudeCodeAdapter, signalOf } from '../src/providers/claude-code.js'
import { createRuntime, memoryConsentStore } from '../src/runtime.js'
import { planOf } from '../src/contract.js'
import { createStandaloneProjection } from '../../radar-core/src/standalone-projection.js'

const src = 'claude-code'
const workerFile = fileURLToPath(new URL('./fixtures/claude-code-worker.mjs', import.meta.url))
const realClaude = process.env.RADAR_TEST_REAL_CLAUDE
const preexisting = `{
  "large": 9007199254740993999,
  "auth_like_fixture": "synthetic-private-value",
  "hooks": { "Stop"  : [ {"matcher":"", "hooks":[{"type":"command","command":"/usr/bin/true # third party"}]} ], "UserPromptSubmit": [] }
}\n`

async function setup(t, { initial = preexisting, real = false } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent radar cli-')))
  const home = join(root, "isolated home's directory"), app = join(home, 'Library', 'Application Support', 'org.example.long-bundle.for-claude-code-test')
  const config = join(home, '.claude'), settings = join(config, 'settings.json')
  await mkdir(app, { recursive: true, mode: 0o700 })
  if (initial !== null) {
    await mkdir(config, { mode: 0o700 })
    await writeFile(settings, initial, { mode: 0o640 })
  }
  const claude = real ? realClaude : join(home, 'fake-claude')
  if (!real) await writeFile(claude, '#!/bin/sh\nprintf "2.1.332 (Claude Code)\\n"\n', { mode: 0o700 })
  const workers = []
  t.after(async () => {
    for (const worker of workers) if (worker.child.exitCode === null && worker.child.signalCode === null) {
      worker.child.kill('SIGKILL'); await worker.exited
    }
    await rm(root, { recursive: true, force: true })
  })
  async function start({ unverified = false, staleMs, workerPath = workerFile, workerArgs = [] } = {}) {
    const child = spawn(process.execPath, [workerPath, home, app, claude, unverified ? 'unverified' : 'verified', String(staleMs ?? ''), ...workerArgs], { cwd: root, env: {}, stdio: ['pipe', 'pipe', 'pipe'] })
    const exited = once(child, 'exit')
    const pushes = [], pending = new Map()
    const lines = createInterface({ input: child.stdout })
    let seq = 0
    lines.on('line', (line) => {
      const data = JSON.parse(line)
      if (data.event) pushes.push(data)
      else { pending.get(data.id)?.(data); pending.delete(data.id) }
    })
    async function rpc(method, params = {}, expectedCode) {
      const id = ++seq
      const timeout = setTimeout(() => pending.get(id)?.({ code: 'RPC_TIMEOUT' }), 3000)
      const response = await new Promise((resolve) => { pending.set(id, resolve); child.stdin.write(JSON.stringify({ id, method, params }) + '\n') })
      clearTimeout(timeout)
      if (expectedCode) { assert.equal(response.code, expectedCode); return }
      assert.equal(response.ok, true, JSON.stringify(response)); return response.result
    }
    const worker = { child, exited, pushes, rpc, stop: async () => { await rpc('stop'); assert.deepEqual(await exited, [0, null]) } }
    workers.push(worker)
    return worker
  }
  return { root, home, app, config, settings, claude, start }
}
const row = (rows) => rows.find((v) => v.src === src)
const selection = (diagnostic, allow = true) => ({ src, planId: diagnostic.plan.planId, allow })
const connect = async (worker) => row(await worker.rpc('connect', { selections: [selection(row(await worker.rpc('discover')))] }))
const getSettings = async (fixture) => JSON.parse(await readFile(fixture.settings, 'utf8'))
const owned = (settings, event) => settings.hooks[event].flatMap(({ hooks }) => hooks).filter((hook) => hook.command.includes('agent-radar:claude-code:v1'))

async function eventually(get, predicate = Boolean) {
  for (let i = 0; i < 150; i++) {
    const value = await get()
    if (predicate(value)) return value
    await delay(20)
  }
  assert.fail('expected projected condition was not observed')
}
async function hook(fx, settings, event, session, data = {}, entrypoint = 'cli') {
  const [{ command }] = owned(settings, event)
  const transcript = join(fx.config, 'projects', 'workspace', `${session}.jsonl`)
  const child = spawn('/bin/sh', ['-c', command], { cwd: fx.root, env: { CLAUDE_CODE_ENTRYPOINT: entrypoint }, stdio: ['pipe', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.on('data', (b) => output += b)
  child.stderr.on('data', (b) => output += b)
  child.stdin.on('error', () => {})
  const close = once(child, 'close')
  child.stdin.end(JSON.stringify({ hook_event_name: event, session_id: session, transcript_path: transcript, prompt_id: 'prompt-radar-1', ...data }))
  assert.deepEqual(await close, [0, null]); assert.equal(output, '')
}

async function sendWire(fx, event, session, prompt) {
  const data = hookEnvelope({ hook_event_name: event, session_id: session, prompt_id: prompt,
    transcript_path: join(fx.config, 'projects', 'workspace', `${session}.jsonl`) }, event, 'cli')
  assert.ok(data)
  const old = process.cwd()
  process.chdir(fx.app)
  return new Promise(resolve => {
    const sock = dial(socketName)
    let finished = false
    const done = value => {
      if (finished) return
      finished = true
      process.chdir(old)
      resolve(value)
    }
    sock.once('error', error => done(error.code))
    sock.once('connect', () => sock.end(JSON.stringify(data)))
    sock.once('close', () => done('sent'))
  })
}

async function saveCapacityFrame(worker, step, scenario = 'live', withCodex = true) {
  const trace = process.env.RADAR_CAPACITY_TRACE
  if (!trace) return
  const [feed, diagnostics] = await Promise.all([worker.rpc('feed'), worker.rpc('diagnostics')])
  const frames = JSON.parse(await readFile(trace, 'utf8').catch(() => '[]'))
  const rows = [row(diagnostics), ...(withCodex ? [{ src: 'codex', state: 'connected', authorized: true, reason: null }] : [])]
  frames.push({ scenario, step, feed, diagnostics: rows })
  await writeFile(trace, JSON.stringify(frames))
}

test('pipe preview/decline/drift and repeat connect/revoke preserve byte-identical third-party settings', async (t) => {
  const fx = await setup(t)
  const w = await fx.start()
  const before = row(await w.rpc('discover'))
  assert.equal(before.version, '2.1.332'); assert.equal(before.authorized, false)
  assert.equal(before.plan.writes.length, 1)
  assert.doesNotMatch(JSON.stringify(before.plan), /synthetic-private-value|third party/)
  assert.equal(row(await w.rpc('connect', { selections: [selection(before, false)] })).authorized, false)
  assert.equal(await readFile(fx.settings, 'utf8'), preexisting)
  await writeFile(fx.settings, preexisting + ' ')
  assert.equal(row(await w.rpc('connect', { selections: [selection(before)] })).reason, 'CONFIG_DRIFT')
  assert.equal(await readFile(fx.settings, 'utf8'), preexisting + ' ')
  const preview = row(await w.rpc('discover'))
  const result = await w.rpc('connect', { selections: [selection(preview)] })
  assert.equal(row(result).state, 'connected'); assert.deepEqual(row(result).actions, [])
  const installed = await readFile(fx.settings, 'utf8')
  for (let i = 0; i < 3; i++) assert.equal(row(await w.rpc('connect', { selections: [selection(preview)] })).state, 'connected')
  assert.equal(await readFile(fx.settings, 'utf8'), installed)
  for (const event of events) assert.equal(owned(JSON.parse(installed), event).length, 1)
  assert.equal((await lstat(fx.settings)).mode & 0o777, 0o640)
  assert.equal((await lstat(join(fx.app, socketName))).mode & 0o777, 0o600)
  assert.equal((await w.rpc('revoke', { src })).revokePending, false)
  assert.equal((await w.rpc('revoke', { src })).authorized, false)
  assert.equal(await readFile(fx.settings, 'utf8'), preexisting + ' ')
  await w.stop()
})

test('unverified UserPromptSubmit is unknown and never counted as running', async (t) => {
  const fx = await setup(t)
  const w = await fx.start({ unverified: true })
  assert.equal((await connect(w)).state, 'connected')
  const session = randomUUID()
  const config = JSON.parse(await readFile(fx.settings, 'utf8'))
  await hook(fx, config, 'UserPromptSubmit', session, { prompt_id: 'prompt-unverified' })
  const feed = await eventually(() => w.rpc('feed'), value => value.items.some(item => item.ref === session))
  const item = feed.items.find(value => value.ref === session)
  assert.equal(item.status, 'unknown')
  assert.equal(feed.counts.running, 0)
  await hook(fx, config, 'SessionEnd', session, { prompt_id: 'prompt-unverified' })
  const ended = await eventually(() => w.rpc('feed'), value => value.items.find(item => item.ref === session)?.status === 'unknown')
  assert.equal(ended.counts.running, 0)
  assert.equal(ended.counts.doneUnread, 0, 'closing a CLI session cannot fabricate a successful result')
  await w.stop()
})

test('quiet verified work stays running on heartbeat and withdraws when its exact process exits without Stop', async (t) => {
  const fx = await setup(t)
  const w = await fx.start({ staleMs: 1200 })
  const grant = await connect(w)
  assert.equal(grant.state, 'connected')
  assert.equal(grant.titlesEnabled, false, 'process verification must not grant title access')
  assert.match(JSON.stringify(grant.plan), /进程 PID、启动时间与可执行路径/u)
  const config = await getSettings(fx), reusedSession = randomUUID()
  await hook(fx, config, 'UserPromptSubmit', reusedSession, { prompt_id: 'silent-turn-reused' })
  const running = await eventually(() => w.rpc('feed'), value => value.items.some(item => item.ref === reusedSession && item.status === 'running'))
  assert.equal(running.counts.running, 1)
  await delay(1500)
  const refreshed = await w.rpc('feed')
  assert.equal(refreshed.items.find(item => item.ref === reusedSession)?.status, 'running', 'heartbeat must keep a quiet but verified process fresh')
  await writeFile(join(fx.app, 'synthetic-claude-process-state'), 'reused')
  const reused = await eventually(() => w.rpc('feed'), value => value.items.some(item => item.ref === reusedSession && item.status === 'unknown'))
  assert.equal(reused.counts.running, 0, 'same PID with a changed start time is not the original process')
  await writeFile(join(fx.app, 'synthetic-claude-process-state'), 'alive')
  const session = randomUUID()
  await hook(fx, config, 'UserPromptSubmit', session, { prompt_id: 'silent-turn-exit' })
  await eventually(() => w.rpc('feed'), value => value.items.some(item => item.ref === session && item.status === 'running'))
  await delay(1500)
  assert.equal((await w.rpc('feed')).items.find(item => item.ref === session)?.status, 'running')
  await writeFile(join(fx.app, 'synthetic-claude-process-state'), 'exited')
  const exited = await eventually(() => w.rpc('feed'), value => value.items.some(item => item.ref === session && item.status === 'unknown'))
  assert.equal(exited.counts.running, 0, 'process exit without an outcome must withdraw running, not invent success')
  const exitRow = exited.items.find(item => item.ref === session)
  await delay(1300)
  const afterRepeatedPollWindow = await w.rpc('feed')
  assert.equal(afterRepeatedPollWindow.items.find(item => item.ref === session)?.updatedAt, exitRow.updatedAt,
    'the same observed exit must not be polled into repeated updatedAt refreshes')
  await w.stop()
})

test('late Claude Code stops cannot finish a newer ambiguous turn; explicit current stop resolves it once', async (t) => {
  const fx = await setup(t)
  const w = await fx.start()
  assert.equal((await connect(w)).state, 'connected')
  const config = await getSettings(fx), session = randomUUID()
  await hook(fx, config, 'UserPromptSubmit', session, { prompt_id: 'turn-A' })
  const first = await eventually(() => w.rpc('feed'), feed => feed.items.find(item => item.ref === session)?.status === 'running')
  await hook(fx, config, 'UserPromptSubmit', session, { prompt_id: 'turn-B' })
  const second = await eventually(() => w.rpc('feed'), feed => feed.items.find(item => item.ref === session)?.turnKey !== first.items.find(item => item.ref === session)?.turnKey)
  assert.equal(second.items.find(item => item.ref === session)?.status, 'running')

  await hook(fx, config, 'Stop', session, { prompt_id: undefined })
  await hook(fx, config, 'Stop', session, { prompt_id: 'turn-A' })
  let feed = await w.rpc('feed')
  assert.equal(feed.counts.running, 1, 'ambiguous promptless and identified stale A stops must leave B running')
  assert.equal(feed.counts.doneUnread, 0, 'stale or ambiguous stops must not generate B completion reminders')

  await hook(fx, config, 'Stop', session, { prompt_id: 'turn-B' })
  feed = await eventually(() => w.rpc('feed'), value => value.items.find(item => item.ref === session)?.status === 'done')
  assert.equal(feed.counts.doneUnread, 1)
  await hook(fx, config, 'Stop', session, { prompt_id: 'turn-A' })
  await hook(fx, config, 'Stop', session, { prompt_id: 'turn-B' })
  assert.equal((await w.rpc('feed')).counts.doneUnread, 1, 'duplicates and out-of-order terminal events are idempotent')

  await hook(fx, config, 'UserPromptSubmit', session, { prompt_id: 'turn-C' })
  const third = await eventually(() => w.rpc('feed'), value => value.items.find(item => item.ref === session && item.turnKey !== second.items.find(row => row.ref === session)?.turnKey && item.status === 'running'))
  const thirdKey = third.items.find(item => item.ref === session && item.turnKey !== second.items.find(row => row.ref === session)?.turnKey)?.turnKey
  await hook(fx, config, 'Stop', session, { prompt_id: undefined })
  feed = await eventually(() => w.rpc('feed'), value => value.items.find(item => item.ref === session && item.turnKey === thirdKey)?.status === 'done')
  assert.equal(feed.counts.doneUnread, 1, 'a later unambiguous single turn may complete without prompt_id')
  await w.stop()
})

test('replayed accepted prompt IDs cannot replace a newer Claude Code turn', async (t) => {
  const fx = await setup(t)
  const w = await fx.start()
  assert.equal((await connect(w)).state, 'connected')
  const config = await getSettings(fx), session = randomUUID()
  const send = (event, prompt_id) => hook(fx, config, event, session, { prompt_id })
  await send('UserPromptSubmit', undefined)
  assert.equal((await w.rpc('feed')).items.some(value => value.ref === session), false,
    'a submit without prompt_id cannot claim a later valid identifier')
  await send('UserPromptSubmit', 'replay-A')
  await eventually(() => w.rpc('feed'), value => value.counts.running === 1)
  await send('Stop', 'replay-A')
  const afterA = await eventually(() => w.rpc('feed'), value => value.counts.doneUnread === 1)
  const noticeCountA = w.pushes.filter(value => value.event === 'notifications').flatMap(value => value.data).length
  await send('UserPromptSubmit', 'replay-B')
  const afterB = await eventually(() => w.rpc('feed'), value => value.counts.running === 1)
  const bRow = afterB.items.find(value => value.ref === session)
  assert.notEqual(bRow.turnKey, afterA.items.find(value => value.ref === session).turnKey)
  await send('UserPromptSubmit', 'replay-B')
  let repeatedCurrent = await w.rpc('feed')
  assert.equal(repeatedCurrent.items.find(value => value.ref === session)?.turnKey, bRow.turnKey)
  assert.equal(repeatedCurrent.items.find(value => value.ref === session)?.updatedAt, bRow.updatedAt,
    'repeated current Submit is a no-op')

  // The exact replay order from R6: old Submit A, then old Stop A.
  await send('UserPromptSubmit', 'replay-A')
  await send('Stop', 'replay-A')
  const afterReplay = await w.rpc('feed')
  const replayRow = afterReplay.items.find(value => value.ref === session)
  assert.equal(replayRow.turnKey, bRow.turnKey)
  assert.equal(replayRow.status, 'running')
  assert.equal(replayRow.updatedAt, bRow.updatedAt)
  assert.equal(afterReplay.counts.running, 1)
  assert.equal(afterReplay.counts.doneUnread, 0)
  assert.equal(w.pushes.filter(value => value.event === 'notifications').flatMap(value => value.data).length, noticeCountA,
    'replayed historical prompt must not create another completion notice')

  await send('Stop', 'replay-B')
  const doneB = await eventually(() => w.rpc('feed'), value => value.counts.doneUnread === 1)
  assert.equal(doneB.items.find(value => value.ref === session)?.status, 'done')
  await send('UserPromptSubmit', 'replay-C')
  const c = await eventually(() => w.rpc('feed'), value => value.counts.running === 1)
  const cRow = c.items.find(value => value.ref === session)
  await send('UserPromptSubmit', 'replay-A')
  await send('Stop', 'replay-A')
  const afterMultiReplay = await w.rpc('feed')
  assert.equal(afterMultiReplay.items.find(value => value.ref === session)?.turnKey, cRow.turnKey)
  assert.equal(afterMultiReplay.counts.running, 1)
  assert.equal(afterMultiReplay.counts.doneUnread, 0)

  const otherSession = randomUUID()
  await hook(fx, config, 'UserPromptSubmit', otherSession, { prompt_id: 'replay-A' })
  let twoSessions = await eventually(() => w.rpc('feed'), value => value.items.filter(item => item.status === 'running').length === 2)
  assert.equal(twoSessions.items.filter(item => item.status === 'running').length, 2,
    'a prompt_id may be reused by a different session in the same process')
  await hook(fx, config, 'Stop', otherSession, { prompt_id: 'replay-A' })
  twoSessions = await eventually(() => w.rpc('feed'), value => value.counts.running === 1)
  assert.equal(twoSessions.items.find(value => value.ref === session)?.status, 'running')
  await w.stop()
})

test('accepted prompt IDs remain deduplicated beyond 128 turns until process exit', async (t) => {
  const fx = await setup(t)
  const w = await fx.start()
  assert.equal((await connect(w)).state, 'connected')
  const config = await getSettings(fx), session = randomUUID()
  const send = (event, prompt_id) => hook(fx, config, event, session, { prompt_id })
  await send('UserPromptSubmit', 'long-A')
  await eventually(() => w.rpc('feed'), value => value.counts.running === 1)
  await send('Stop', 'long-A')
  const aDone = await eventually(() => w.rpc('feed'), value => value.counts.doneUnread === 1)

  for (let i = 0; i < 128; i++) {
    const promptId = `long-middle-${i}`
    await send('UserPromptSubmit', promptId)
    await send('Stop', promptId)
  }
  const noticeBaseline = w.pushes.filter(value => value.event === 'notifications').flatMap(value => value.data).length
  await send('UserPromptSubmit', 'long-B')
  const b = await eventually(() => w.rpc('feed'), value => value.counts.running === 1)
  const bRow = b.items.find(value => value.ref === session)
  assert.notEqual(bRow.turnKey, aDone.items.find(value => value.ref === session).turnKey)

  await send('UserPromptSubmit', 'long-A')
  await send('Stop', 'long-A')
  let replay = await w.rpc('feed')
  assert.equal(replay.items.find(value => value.ref === session)?.turnKey, bRow.turnKey)
  assert.equal(replay.items.find(value => value.ref === session)?.updatedAt, bRow.updatedAt)
  assert.equal(replay.counts.running, 1)
  assert.equal(replay.counts.doneUnread, 0)
  assert.equal(w.pushes.filter(value => value.event === 'notifications').flatMap(value => value.data).length, noticeBaseline)

  await send('Stop', 'long-B')
  const bDone = await eventually(() => w.rpc('feed'), value => value.counts.doneUnread === 1)
  assert.equal(bDone.items.find(value => value.ref === session)?.turnKey, bRow.turnKey)
  assert.equal(w.pushes.filter(value => value.event === 'notifications').flatMap(value => value.data).length, noticeBaseline + 1)
  await send('Stop', 'long-B')
  assert.equal((await w.rpc('feed')).counts.doneUnread, 1)
  assert.equal(w.pushes.filter(value => value.event === 'notifications').flatMap(value => value.data).length, noticeBaseline + 1)

  await send('UserPromptSubmit', 'long-C')
  const c = await eventually(() => w.rpc('feed'), value => value.counts.running === 1)
  assert.notEqual(c.items.find(value => value.ref === session)?.turnKey, bRow.turnKey)
  await w.stop()
})

test('512 active session identities are never LRU-evicted to admit a 513th', async (t) => {
  const fx = await setup(t)
  const projects = [join(fx.config, 'projects')]
  const sessions = new Map(), ids = Array.from({ length: 512 }, () => randomUUID())
  let limits = 0
  const resource = { acceptedPromptDigests: 0, onLimit: () => { limits++ } }
  const process = { pid: 9101, started: 7, path: fx.claude }
  const event = (kind, session, prompt_id) => signalOf({ event: kind, session, prompt: prompt_id,
    transcript: join(fx.config, 'projects', 'workspace', `${session}.jsonl`) }, projects, sessions, false, process, resource)
  const firstA = event('UserPromptSubmit', ids[0], 'shared-accepted-id')
  assert.equal(firstA?.state, 'running')
  for (let i = 1; i < ids.length; i++) assert.equal(event('UserPromptSubmit', ids[i], `pressure-${i}`)?.state, 'running')
  assert.equal(sessions.size, 512)
  assert.equal(resource.acceptedPromptDigests, 512)
  const firstEntry = [...sessions.values()].find(value => value.sessionId === ids[0])
  const firstTurnKey = firstEntry.epoch
  assert.ok(firstTurnKey)
  assert.ok([...firstEntry.acceptedPromptIds][0], 'only a compact accepted-ID digest is retained')

  assert.equal(event('UserPromptSubmit', randomUUID(), 'pressure-overflow'), null)
  assert.equal(sessions.size, 512)
  assert.equal(limits, 1, 'capacity pressure is reported, not hidden by an LRU eviction')
  assert.equal(firstEntry.epoch, firstTurnKey)
  assert.equal(event('Stop', ids[0], 'shared-accepted-id')?.state, 'done')
  assert.equal(event('Stop', ids[0], 'shared-accepted-id'), null, 'a terminal duplicate is idempotent')
  const fresh = event('UserPromptSubmit', ids[0], 'pressure-512-next')
  assert.equal(fresh?.state, 'running', 'an existing active session still accepts a real next turn')
  assert.notEqual(fresh.epochId, firstTurnKey)
  assert.equal(event('UserPromptSubmit', ids[0], 'shared-accepted-id'), null,
    'known IDs remain deduplicated after 513th-session pressure')
  assert.equal(event('Stop', ids[0], 'shared-accepted-id'), null, 'old Stop cannot finish the fresh turn')
  assert.equal(firstEntry.epoch, fresh.epochId)
  assert.equal(sessions.size, 512)
  assert.equal(resource.acceptedPromptDigests, 513)
})

test('accepted-ID resource exhaustion fails closed without replacing the active turn', async (t) => {
  const fx = await setup(t)
  const sessions = new Map(), session = randomUUID()
  let limited = 0
  const resource = { acceptedPromptDigests: 0, onLimit: () => { limited++ } }
  const process = { pid: 9102, started: 8, path: fx.claude }
  const send = (event, prompt) => signalOf({ event, session, prompt,
    transcript: join(fx.config, 'projects', 'workspace', `${session}.jsonl`) }, [join(fx.config, 'projects')], sessions, false, process, resource)
  const first = send('UserPromptSubmit', 'cap-A')
  assert.equal(first?.state, 'running')
  const entry = [...sessions.values()][0], epoch = entry.epoch
  resource.acceptedPromptDigests = 131072
  assert.equal(send('UserPromptSubmit', 'cap-B'), null)
  assert.equal(limited, 1)
  assert.equal(entry.epoch, epoch, 'capacity must not mutate the current epoch')
  assert.equal(send('UserPromptSubmit', 'cap-A'), null, 'accepted history remains protected at capacity')
  assert.equal(send('Stop', 'cap-A')?.state, 'done', 'the existing current turn can still finish normally')
})

test('production worker rejects only overflow events, preserves B, and recovers after verified process exit', async (t) => {
  const fx = await setup(t)
  const workerPath = fileURLToPath(new URL('./fixtures/claude-code-capacity-worker.mjs', import.meta.url))
  const w = await fx.start({ workerPath, workerArgs: ['{}'] })
  const peerFile = join(fx.app, 'synthetic-peer-pid')
  await writeFile(peerFile, '1001')
  assert.equal((await connect(w)).state, 'connected')
  const config = await getSettings(fx), session = randomUUID(), overflow = randomUUID()
  const notifications = () => w.pushes.filter(value => value.event === 'notifications').flatMap(value => value.data)

  assert.equal(await sendWire(fx, 'UserPromptSubmit', session, 'A'), 'sent')
  assert.equal(await sendWire(fx, 'Stop', session, 'A'), 'sent')
  assert.equal(await sendWire(fx, 'UserPromptSubmit', session, 'B'), 'sent')
  const running = await eventually(() => w.rpc('feed'), feed => feed.items.find(item => item.ref === session)?.status === 'running')
  const b = running.items.find(item => item.ref === session)
  const noticeBase = notifications().length
  await writeFile(peerFile, '1002')
  for (let index = 1; index < 512; index++) {
    const filler = randomUUID()
    assert.equal(await sendWire(fx, 'UserPromptSubmit', filler, `filler-${index}`), 'sent')
    assert.equal(await sendWire(fx, 'Stop', filler, `filler-${index}`), 'sent')
  }
  const full = await eventually(() => w.rpc('feed'), feed => feed.counts.doneUnread === 511)
  assert.equal(full.counts.running, 1)
  const bAtCapacity = full.items.find(item => item.ref === session)
  const noticeAtCapacity = notifications().length
  await saveCapacityFrame(w, '512')
  await writeFile(peerFile, '1001')
  assert.equal(await sendWire(fx, 'UserPromptSubmit', overflow, 'overflow-A'), 'sent')
  assert.equal(await sendWire(fx, 'UserPromptSubmit', overflow, 'overflow-A'), 'sent', 'repeated capacity refusal must not close the listener')
  await delay(60)
  const limited = await w.rpc('diagnostics')
  assert.equal(row(limited).state, 'connected')
  assert.deepEqual(row(limited).coverage, { completeness: 'partial', reason: 'RESOURCE_LIMIT' })
  const afterReject = await w.rpc('feed'), currentB = afterReject.items.find(item => item.ref === session)
  assert.deepEqual([currentB.status, currentB.updatedAt, currentB.turnKey, currentB.instanceId, afterReject.counts.running],
    ['running', bAtCapacity.updatedAt, b.turnKey, b.instanceId, 1])
  assert.equal(notifications().length, noticeAtCapacity)
  await saveCapacityFrame(w, '513')

  await sendWire(fx, 'UserPromptSubmit', session, 'A')
  await sendWire(fx, 'Stop', session, 'A')
  const replay = await w.rpc('feed')
  assert.equal(replay.items.find(item => item.ref === session)?.turnKey, b.turnKey)
  assert.equal(replay.items.find(item => item.ref === session)?.status, 'running')
  assert.equal(notifications().length, noticeAtCapacity)
  await sendWire(fx, 'Stop', session, 'B')
  await eventually(() => w.rpc('feed'), feed => feed.items.find(item => item.ref === session)?.status === 'done')
  await sendWire(fx, 'Stop', session, 'B')
  assert.equal(notifications().length, noticeAtCapacity + 1, 'B produces one notification, even after duplicate Stop')
  await saveCapacityFrame(w, 'terminal-513', 'terminal')
  await saveCapacityFrame(w, 'terminal-513', 'single', false)

  const pid = w.child.pid, socketPath = join(fx.app, socketName)
  assert.equal((await lstat(socketPath)).isSocket(), true)
  await writeFile(join(fx.app, 'exit-1002'), 'exited')
  await delay(1250)
  await writeFile(peerFile, '1001')
  assert.equal(await sendWire(fx, 'UserPromptSubmit', overflow, 'overflow-A'), 'sent', 'refused ID was not incorrectly remembered')
  const recovered = await eventually(() => w.rpc('feed'), feed => feed.items.some(item => item.ref === overflow && item.status === 'running'))
  assert.equal(recovered.counts.running, 1)
  assert.equal(w.child.pid, pid, 'capacity recovery must not restart the Worker')
  assert.equal((await lstat(socketPath)).isSocket(), true, 'listener entry remains available')
  assert.deepEqual(row(await w.rpc('diagnostics')).coverage, { completeness: 'partial', reason: 'RESOURCE_LIMIT' },
    'a missed event keeps the source visibly partial after capacity recovers')
  await saveCapacityFrame(w, 'after-exit')
  await w.stop()
})

test('digest-cap refusal uses the same live Worker path and verified-exit cleanup', async (t) => {
  const fx = await setup(t)
  const workerPath = fileURLToPath(new URL('./fixtures/claude-code-capacity-worker.mjs', import.meta.url))
  const w = await fx.start({ workerPath, workerArgs: [JSON.stringify({ promptDigests: 2 })] })
  const peerFile = join(fx.app, 'synthetic-peer-pid'), session = randomUUID()
  await writeFile(peerFile, '1001')
  assert.equal((await connect(w)).state, 'connected')
  await sendWire(fx, 'UserPromptSubmit', session, 'digest-A')
  await sendWire(fx, 'Stop', session, 'digest-A')
  await sendWire(fx, 'UserPromptSubmit', session, 'digest-B')
  const b = (await eventually(() => w.rpc('feed'), feed => feed.items.find(item => item.ref === session)?.status === 'running')).items.find(item => item.ref === session)
  await sendWire(fx, 'UserPromptSubmit', session, 'digest-C')
  await delay(50)
  const limited = await w.rpc('diagnostics')
  assert.equal(row(limited).state, 'connected')
  assert.deepEqual(row(limited).coverage, { completeness: 'partial', reason: 'RESOURCE_LIMIT' })
  assert.equal((await w.rpc('feed')).items.find(item => item.ref === session)?.turnKey, b.turnKey)
  await sendWire(fx, 'Stop', session, 'digest-B')
  assert.equal((await w.rpc('feed')).counts.doneUnread, 1)
  await writeFile(join(fx.app, 'exit-1001'), 'exited')
  await delay(1250)
  await writeFile(peerFile, '1002')
  await sendWire(fx, 'UserPromptSubmit', session, 'digest-C')
  const accepted = await eventually(() => w.rpc('feed'), feed => feed.items.some(item => item.ref === session && item.instanceId !== b.instanceId && item.status === 'running'))
  assert.equal(accepted.counts.running, 1)
  assert.deepEqual(row(await w.rpc('diagnostics')).coverage, { completeness: 'partial', reason: 'RESOURCE_LIMIT' })
  const revoked = await w.rpc('revoke', { src })
  assert.equal(revoked.authorized, false)
  assert.equal(revoked.coverage, undefined, 'an explicit successful revoke clears the local coverage gap')
  assert.equal(await readFile(fx.settings, 'utf8'), preexisting)
  await w.stop()
})

test('same raw session and prompt stay isolated across two synthetic Claude process instances', async (t) => {
  const fx = await setup(t)
  const multiWorker = join(fx.root, 'claude-code-multi-instance-worker.mjs')
  const moduleUrls = {
    adapter: new URL('../src/providers/claude-code.js', import.meta.url).href,
    runtime: new URL('../src/runtime.js', import.meta.url).href,
    worker: new URL('../src/worker.js', import.meta.url).href,
    core: new URL('../../radar-core/src/standalone-projection.js', import.meta.url).href,
    hook: new URL('../src/providers/claude-code-hook.js', import.meta.url).href,
  }
  const source = [
    "import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'",
    "import { join } from 'node:path'",
    "import { fileURLToPath } from 'node:url'",
    `import { createClaudeCodeAdapter } from ${JSON.stringify(moduleUrls.adapter)}`,
    `import { fileConsentStore } from ${JSON.stringify(moduleUrls.runtime)}`,
    `import { runWorker } from ${JSON.stringify(moduleUrls.worker)}`,
    `import { createStandaloneProjection } from ${JSON.stringify(moduleUrls.core)}`,
    `const hookScript = fileURLToPath(${JSON.stringify(moduleUrls.hook)})`,
    'const [home, appSupportDirectory, claudePath] = process.argv.slice(2)',
    'process.chdir(appSupportDirectory)',
    "const peerFile = join(appSupportDirectory, 'synthetic-peer-pid'), stateFile = join(appSupportDirectory, 'synthetic-instance-state'), countFile = join(appSupportDirectory, 'synthetic-inspect-counts')",
    'const inspect = pid => {',
    "  if (pid === 1100 || pid === 1200) return { pid, parent: pid + 1, path: '/synthetic/hook-node', started: 1 }",
    '  if (pid !== 1101 && pid !== 1201) return null',
    "  const counts = existsSync(countFile) ? JSON.parse(readFileSync(countFile, 'utf8')) : {}",
    '  counts[String(pid)] = (counts[String(pid)] ?? 0) + 1',
    "  writeFileSync(countFile, JSON.stringify(counts))",
    "  const states = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : {}",
    "  if (states[String(pid)] === 'exited') return 'exited'",
    "  return { pid, parent: 1, path: realpathSync(claudePath), started: pid === 1101 ? 20 : 30 }",
    '}',
    'const processProbe = { peerPid: () => Number(readFileSync(peerFile, \'utf8\')), inspect }',
    'runWorker({ adapters: [createClaudeCodeAdapter({ home, appSupportDirectory, claudePath, hookNode: process.execPath, hookScript, processProbe })],',
    '  store: fileConsentStore(appSupportDirectory), projection: createStandaloneProjection({ notificationLedgerPath: join(appSupportDirectory, \'test-ledger.json\') }) })',
  ].join('\n')
  await writeFile(multiWorker, source)
  const w = await fx.start({ workerPath: multiWorker })
  assert.equal((await connect(w)).state, 'connected')
  const config = await getSettings(fx), session = randomUUID(), prompt_id = 'same-round-id'
  const peerFile = join(fx.app, 'synthetic-peer-pid'), stateFile = join(fx.app, 'synthetic-instance-state'), countFile = join(fx.app, 'synthetic-inspect-counts')
  await writeFile(peerFile, '')
  await hook(fx, config, 'UserPromptSubmit', session, { prompt_id })
  const unverified = await eventually(() => w.rpc('feed'), feed => feed.items.some(item => item.ref === session && item.status === 'unknown'))
  assert.equal(unverified.counts.running, 0)

  await writeFile(peerFile, '1100')
  await hook(fx, config, 'UserPromptSubmit', session, { prompt_id })
  const first = await eventually(() => w.rpc('feed'), feed => feed.items.filter(item => item.ref === session && item.status === 'running').length === 1)
  const instanceI = first.items.find(item => item.ref === session && item.status === 'running').instanceId

  await writeFile(peerFile, '1200')
  await hook(fx, config, 'UserPromptSubmit', session, { prompt_id })
  let both = await eventually(() => w.rpc('feed'), feed => feed.items.filter(item => item.ref === session && item.status === 'running').length === 2)
  const running = both.items.filter(item => item.ref === session && item.status === 'running')
  const instanceJ = running.find(item => item.instanceId !== instanceI)?.instanceId
  assert.ok(instanceI && instanceJ && instanceI !== instanceJ, 'each synthetic process must retain its own instance identity')
  assert.equal(new Set(running.map(item => item.turnKey)).size, 2, 'same prompt_id still creates independent instance epochs')

  await writeFile(stateFile, JSON.stringify({ '1101': 'exited' }))
  const exitedI = await eventually(() => w.rpc('feed'), feed => feed.items.some(item => item.ref === session && item.instanceId === instanceI && item.status === 'unknown'))
  assert.equal(exitedI.items.find(item => item.ref === session && item.instanceId === instanceJ)?.status, 'running')
  const iRow = exitedI.items.find(item => item.ref === session && item.instanceId === instanceI)

  await writeFile(peerFile, '1100')
  await hook(fx, config, 'Stop', session, { prompt_id })
  await writeFile(stateFile, JSON.stringify({ '1101': 'exited' }))
  const stoppedPollCount = JSON.parse(await readFile(countFile, 'utf8'))['1101']
  await delay(1300)
  both = await w.rpc('feed')
  assert.equal(JSON.parse(await readFile(countFile, 'utf8'))['1101'], stoppedPollCount,
    'adapter must stop upstream process inspection after its one exit observation')
  assert.equal(both.items.find(item => item.ref === session && item.instanceId === instanceI)?.updatedAt, iRow.updatedAt,
    'old exited instance does not repeatedly refresh')
  assert.equal(both.items.find(item => item.ref === session && item.instanceId === instanceJ)?.status, 'running',
    'late Stop from I cannot complete J')
  assert.equal(both.counts.running, 1)

  await writeFile(peerFile, '1200')
  await hook(fx, config, 'Stop', session, { prompt_id })
  both = await eventually(() => w.rpc('feed'), feed => feed.items.some(item => item.ref === session && item.instanceId === instanceJ && item.status === 'done'))
  assert.equal(both.counts.doneUnread, 1)
  await writeFile(stateFile, JSON.stringify({ '1101': 'exited' }))
  await delay(1200)
  both = await w.rpc('feed')
  assert.equal(both.counts.doneUnread, 1, 'duplicate exit is idempotent after J completion')
  assert.equal(both.items.find(item => item.ref === session && item.instanceId === instanceJ)?.status, 'done')
  await w.stop()
})

test('older Hook consent without process-liveness scope does not auto-enable heartbeat', async (t) => {
  const fx = await setup(t)
  const first = await fx.start()
  const grant = await connect(first)
  assert.equal(grant.state, 'connected')
  await first.stop()
  const consentPath = join(fx.app, 'consents.v1.json')
  const consent = JSON.parse(await readFile(consentPath, 'utf8'))
  consent.records[src].scope.risks = consent.records[src].scope.risks.filter(risk => !risk.includes('进程 PID'))
  await writeFile(consentPath, JSON.stringify(consent))
  const resumed = await fx.start()
  const diagnostic = row(await resumed.rpc('discover'))
  assert.equal(diagnostic.state, 'detected')
  assert.equal(diagnostic.reason, 'NOT_AUTHORIZED')
  assert.deepEqual((await resumed.rpc('feed')).items, [])
  await resumed.stop()
})

test('process-liveness receipt is allowed without title scope and fenced after revoke', async (t) => {
  const session = randomUUID(), instanceId = 'verified-instance', epochId = 'verified-turn'
  const risk = '仅核验发起 Hook 的 Claude Code 进程 PID、启动时间与可执行路径，以证明同一会话轮次仍存活；不读取内容，也不授予标题或导航权限。'
  let captured, now = Date.now()
  const adapter = {
    id: src,
    detect: async () => ({ installed: true, version: '2.1.332' }),
    plan: () => ({ reads: [], writes: [], dialogs: [], risks: [risk] }),
    processEvidenceRisk: () => risk,
    apply: () => [], revoke: () => {}, capabilities: () => [], invoke: () => {},
    subscribe: async (_cursor, emit, ctx) => {
      captured = ctx.observeProcess
      emit({ src, sessionId: session, ref: session, root: true, instanceId, epochId,
        kind: 'session-start', state: 'running', seq: 1, ts: now, eventId: 'test-process-event' }, { replay: false })
      return { unsubscribe: () => {} }
    },
  }
  const runtime = createRuntime({ adapters: [adapter], projection: createStandaloneProjection({ now: () => now }), store: memoryConsentStore(), now: () => now })
  t.after(() => runtime.stop())
  await runtime.start()
  const discovered = row(await runtime.discover())
  assert.notEqual(discovered.titlesEnabled, true, 'no title plan or title permission is exposed')
  await runtime.connect([selection(discovered)])
  assert.equal(captured({ sessionId: session, instanceId, epochId, observedAt: ++now, state: 'alive' }), true)
  await runtime.revoke(src)
  now += 2
  assert.equal(captured({ sessionId: session, instanceId, epochId, observedAt: now, state: 'alive' }), false,
    'a callback retained by the adapter cannot revive a revoked subscription')
})

for (const source of ['install', 'local build']) test(`Claude Code relocation from ${source} requires the full owned template and identical helpers`, { skip: source === 'local build' && process.platform !== 'darwin' }, async (t) => {
  const fx = await setup(t)
  const store = memoryConsentStore()
  let install = join(fx.home, 'Applications/Agent Radar.app/Contents/Resources')
  if (source === 'local build') {
    const root = await mkdtemp('/private/tmp/agent-radar-local.ab')
    t.after(() => rm(root, { recursive: true, force: true }))
    install = join(root, 'Agent Radar - LOCAL UNSIGNED.app/Contents/Resources')
  }
  async function bundle(base) {
    await mkdir(join(base, 'node/bin'), { recursive: true })
    await mkdir(join(base, 'runtime/src/providers'), { recursive: true })
    const hookNode = join(base, 'node/bin/node'), hookScript = join(base, 'runtime/src/providers/claude-code-hook.js')
    await writeFile(hookNode, 'synthetic node', { mode: 0o700 })
    await writeFile(hookScript, 'synthetic relay', { mode: 0o600 })
    return { hookNode, hookScript, appSupportDirectory: fx.app, home: fx.home, claudePath: fx.claude }
  }
  const original = await bundle(install), moved = await bundle(join(fx.root, 'new/Contents/Resources'))
  const cwd = process.cwd()
  process.chdir(fx.app)
  t.after(() => process.chdir(cwd))
  const boot = (opts) => {
    const runtime = createRuntime({ store, adapters: [createClaudeCodeAdapter(opts)] })
    t.after(() => runtime.stop())
    return runtime
  }
  const first = boot(original)
  const preview = row(await first.start())
  assert.equal(row(await first.connect([selection(preview)])).state, 'connected')
  await first.stop()
  const installed = await readFile(fx.settings, 'utf8')
  const restarted = boot(moved)
  const resumed = row(await restarted.start())
  assert.equal(resumed.reason, 'NOT_AUTHORIZED')
  assert.equal(resumed.plan.writes.length, 1, 'bundle relocation requires explicit migration consent')
  assert.equal(row(await restarted.connect([selection(resumed)])).state, 'connected')
  const migratedSettings = await getSettings(fx)
  assert.equal(migratedSettings.hooks.Stop[0].hooks[0].command, '/usr/bin/true # third party')
  assert.ok(migratedSettings.hooks.SessionEnd.flatMap(group => group.hooks).some(hook => hook.command.includes('stable2')))
  await restarted.stop()
  const adapter = createClaudeCodeAdapter(moved)
  const ctx = { signal: new AbortController().signal, owned: store.load()[src].contribs }
  assert.throws(() => adapter.plan({ ...ctx, owned: [{ ...ctx.owned[0], marker: 'agent-radar:foreign' }] }), { code: 'CONFLICT' })
  const mutate = (fn) => { const file = JSON.parse(installed); fn(file.hooks); return JSON.stringify(file) }
  for (const altered of [installed.replaceAll('Agent Radar', 'Other'), installed.replace('exit 0', 'exit 1'),
    installed.replace('claude-code.v1.sock', 'other.sock'), mutate(h => { h.SessionStart = [] }),
    mutate(h => h.SessionStart.push(h.SessionStart[0])), mutate(h => { h.SessionStart[0].matcher = 'x' }),
    mutate(h => { h.SessionStart[0].hooks[0].timeout = 2 }),
    mutate(h => { h.SessionStart[0].hooks[0].command = h.SessionStart[0].hooks[0].command.replaceAll('Agent Radar', 'Other') })]) {
    await writeFile(fx.settings, altered)
    assert.throws(() => adapter.plan(ctx), { code: 'CONFLICT' })
    assert.throws(() => adapter.revoke(ctx.owned, ctx), { code: 'CONFLICT' })
    assert.equal(await readFile(fx.settings, 'utf8'), altered)
  }
  await writeFile(fx.settings, installed)
  assert.equal(adapter.plan(ctx).writes.length, 1, 'migration must not inspect former bundle helpers')
  const last = boot(moved)
  assert.equal(row(await last.start()).reason, 'NOT_AUTHORIZED')
  assert.equal(await readFile(fx.settings, 'utf8'), installed)
  const revoked = await last.revoke(src)
  assert.equal(revoked.revokePending, false, JSON.stringify(revoked))
  assert.equal(await readFile(fx.settings, 'utf8'), preexisting)
  await last.stop()
  process.chdir(cwd)
})

test('reject symlink, invalid settings or edited ownership; retain concurrent third-party hooks on revoke', async (t) => {
  const fx = await setup(t, { initial: null })
  await mkdir(fx.config, { mode: 0o700 })
  const target = join(fx.root, 'alternate.json')
  await writeFile(target, preexisting)
  await symlink(target, fx.settings)
  const w = await fx.start()
  assert.equal(row(await w.rpc('discover')).reason, 'CONFLICT')
  assert.equal(await readFile(target, 'utf8'), preexisting)
  await rm(fx.settings)
  for (const bad of ['{"hooks":{},"hoo\\u006bs":{}}', '{"hooks":{"Stop":true}}', '{']) {
    await writeFile(fx.settings, bad)
    assert.equal(row(await w.rpc('discover')).reason, 'CONFLICT')
    assert.equal(await readFile(fx.settings, 'utf8'), bad)
  }
  await writeFile(fx.settings, preexisting)
  assert.equal((await connect(w)).state, 'connected')
  const file = await getSettings(fx)
  file.hooks.Stop.at(-1).hooks.unshift({ type: 'command', command: 'new-third-party' })
  const ours = file.hooks.Stop.at(-1).hooks[1]
  const original = ours.command
  ours.command += ' # user edited'
  await writeFile(fx.settings, JSON.stringify(file))
  const refused = await w.rpc('revoke', { src })
  assert.equal(refused.reason, 'CONFLICT'); assert.equal(refused.revokePending, true)
  assert.equal(await readFile(fx.settings, 'utf8'), JSON.stringify(file))
  ours.command = original
  await writeFile(fx.settings, JSON.stringify(file))
  assert.equal((await w.rpc('revoke', { src })).revokePending, false)
  const after = await getSettings(fx)
  assert.equal(owned(after, 'Stop').length, 0)
  assert.equal(after.hooks.Stop.at(-1).hooks[0].command, 'new-third-party')
  await w.stop()
})

test('real pipe projection: callbacks are source-bound, metadata-only, deduped and fenced on revoke', async (t) => {
  const fx = await setup(t, { initial: null })
  const w = await fx.start()
  assert.equal((await connect(w)).state, 'connected')
  assert.ok(Buffer.byteLength(join(fx.app, socketName)) > 104)
  const config = await getSettings(fx), session = randomUUID(), foreign = randomUUID()
  const status = async (who = session) => (await w.rpc('feed')).items.find(({ ref }) => ref === who)?.status
  const at = async (expected, who) => eventually(() => status(who), (x) => x === expected)
  await hook(fx, config, 'SessionStart', session)
  assert.equal(await status(), undefined)
  await hook(fx, config, 'UserPromptSubmit', foreign, {}, 'desktop')
  await hook(fx, config, 'UserPromptSubmit', foreign, { transcript_path: join(fx.config, 'projects', 'workspace', session, 'subagents', `${foreign}.jsonl`) })
  await hook(fx, config, 'UserPromptSubmit', foreign, { agent_id: 'explicit-child' })
  assert.equal(await status(foreign), undefined)
  await hook(fx, config, 'UserPromptSubmit', session, { prompt: 'PRIVATE_SYNTHETIC_PROMPT' })
  await at('running')
  await hook(fx, config, 'PermissionRequest', session, { tool_name: 'Read', tool_use_id: 'tool-1', tool_input: { secret: 'PRIVATE_TOOL_INPUT' } })
  await at('needs-approval')
  await hook(fx, config, 'PermissionRequest', session, { tool_name: 'Read', tool_use_id: 'tool-1' })
  await hook(fx, config, 'PostToolUse', session, { tool_use_id: 'unrelated' })
  assert.equal(await status(), 'needs-approval')
  await hook(fx, config, 'PostToolUse', session, { tool_use_id: 'tool-1' })
  await at('running')
  await hook(fx, config, 'Elicitation', session, { elicitation_id: 'elicitation-1', message: 'PRIVATE_MCP_INPUT' })
  await at('needs-answer')
  await hook(fx, config, 'ElicitationResult', session, { elicitation_id: 'elicitation-1', content: { secret: 'PRIVATE_MCP_ANSWER' } })
  await at('running')
  await hook(fx, config, 'Stop', session, { last_assistant_message: 'PRIVATE_RESPONSE' })
  await at('done')
  await hook(fx, config, 'StopFailure', session)
  assert.equal(await status(), 'done')
  await hook(fx, config, 'UserPromptSubmit', session, { prompt_id: 'prompt-radar-2' })
  await at('running')
  await hook(fx, config, 'StopFailure', session, { prompt_id: 'prompt-radar-2' })
  await at('failed')
  const { id: targetId, instanceId = null, turnKey = null } = (await w.rpc('feed')).items.find(item => item.ref === session)
  for (const action of ['open', 'resume', 'dispatch', 'approve', 'answer']) await w.rpc('invoke', {
    src, action, ref: session, expected: {id:targetId,instanceId,turnKey},
  }, 'ACTION_UNAVAILABLE')
  const notices = w.pushes.filter((item) => item.event === 'notifications').flatMap((item) => item.data)
  assert.equal(notices.length, 4)
  assert.equal(new Set(notices.map(({ id }) => id)).size, 4)
  assert.doesNotMatch(JSON.stringify(w.pushes), /PRIVATE_|\.jsonl/)
  assert.doesNotMatch(JSON.stringify(w.pushes.filter(({ event }) => event !== 'diagnostics')), /isolated home/)
  await w.stop()
  await hook(fx, config, 'UserPromptSubmit', session) // removed worker: command silent, no backlog
  const restarted = await fx.start()
  assert.equal(row(await restarted.rpc('discover')).state, 'connected')
  assert.deepEqual((await restarted.rpc('feed')).items, [])
  assert.equal(restarted.pushes.filter((item) => item.event === 'notifications').length, 0)
  restarted.child.kill('SIGKILL')
  assert.deepEqual(await restarted.exited, [null, 'SIGKILL'])
  assert.equal((await lstat(join(fx.app, socketName))).isSocket(), true)
  const recovered = await fx.start()
  assert.equal(row(await recovered.rpc('discover')).state, 'connected')
  assert.deepEqual((await recovered.rpc('feed')).items, [])
  assert.equal((await recovered.rpc('revoke', { src })).revokePending, false)
  await assert.rejects(lstat(fx.config), { code: 'ENOENT' })
  await hook(fx, config, 'UserPromptSubmit', session)
  assert.deepEqual((await recovered.rpc('feed')).items, [])
  await recovered.stop()
})

test('only approved Claude Code titles follow the same project, session and process across prompts', async (t) => {
  const fx = await setup(t)
  const w = await fx.start()
  assert.equal((await connect(w)).titlesEnabled, false)
  const installed = await readFile(fx.settings, 'utf8'), config = JSON.parse(installed)
  const first = randomUUID(), second = randomUUID()
  const item = async session => (await w.rpc('feed')).items.find(v => v.ref === session)
  const at = (session, title, status = 'running') => eventually(() => item(session), v => v?.title === title && v.status === status)
  const named = (session, title, extra) => hook(fx, config, 'SessionStart', session, { session_title: title, ...extra })
  await named(first, 'PRIVATE_UNAUTHORIZED')
  await hook(fx, config, 'UserPromptSubmit', first, { session_title: 'PRIVATE_WRONG_EVENT', prompt: 'PRIVATE_PROMPT' })
  await at(first, 'Claude Code · 无标题')
  const plan = await w.rpc('titlePreview', { src })
  assert.deepEqual(plan.reads, []); assert.deepEqual(plan.writes, [])
  assert.match(plan.risks[0], /SessionStart 和 UserPromptSubmit.*session_title/u)
  assert.equal(row(await w.rpc('connect', { selections: [selection({ plan })] })).titlesEnabled, true)
  assert.equal(await readFile(fx.settings, 'utf8'), installed)
  await at(first, 'Claude Code · 无标题') // no retroactive disclosure
  await named(first, '同名')
  await named(second, '同名')
  assert.equal(await item(second), undefined)
  await hook(fx, config, 'UserPromptSubmit', second)
  const original = await at(first, '同名')
  await at(second, '同名')
  assert.equal((await w.rpc('feed')).counts.running, 2, 'same-name sessions remain separate running roots')
  await named(first, 'PRIVATE_OTHER_PROJECT', { transcript_path: join(fx.config, 'projects', 'elsewhere', `${first}.jsonl`) })
  await named(first, 'PRIVATE_WRONG_ID', { transcript_path: join(fx.config, 'projects', 'workspace', `${second}.jsonl`) })
  await named(first, '修订\u202e sk-123456789ABC')
  assert.equal((await at(first, '修订 <redacted>')).updatedAt, original.updatedAt)
  await hook(fx, config, 'Stop', first, { last_assistant_message: 'PRIVATE_REPLY' })
  await at(first, '修订 <redacted>', 'done')
  assert.equal((await w.rpc('feed')).counts.running, 1, 'ending one same-name session must leave the other active')
  await hook(fx, config, 'UserPromptSubmit', first, { prompt_id: 'prompt-2', session_title: '运行中改名', prompt: 'PRIVATE_BODY_AFTER_RENAME' })
  const renamed = await at(first, '运行中改名')
  await hook(fx, config, 'UserPromptSubmit', first, { prompt_id: 'prompt-2', session_title: 'PRIVATE_REPLAY_TITLE' })
  assert.deepEqual(await item(first), renamed, 'replayed prompt cannot rename or replace its turn')
  await hook(fx, config, 'UserPromptSubmit', first, { prompt_id: 'prompt-3', session_title: 'git status' })
  await at(first, '运行中改名')
  await hook(fx, config, 'UserPromptSubmit', first, { prompt_id: 'prompt-4' })
  await at(first, '运行中改名')
  await at(second, '同名')
  await named(first, undefined, { name: 'PRIVATE_OTHER', title: 'PRIVATE_TITLE' })
  await at(first, 'Claude Code · 无标题')
  await at(second, '同名')
  await named(second, 'git status')
  await at(second, 'Claude Code · 无标题')
  assert.deepEqual(w.pushes.filter(v => v.event === 'notifications').flatMap(v => v.data.map(n => n.title)), ['修订 <redacted>'])
  assert.doesNotMatch(JSON.stringify(w.pushes), /PRIVATE_|sk-123456789ABC|git status/u)
  await named(first, '撤销前')
  await at(first, '撤销前')
  await w.rpc('revoke', { src })
  assert.deepEqual((await w.rpc('feed')).items, [])
  assert.equal((await connect(w)).titlesEnabled, false)
  await hook(fx, config, 'UserPromptSubmit', first)
  await at(first, 'Claude Code · 无标题')
  await w.stop()
})

test('legacy title consent does not grant prompt titles; unverified peers cannot supply titles', async (t) => {
  const fx = await setup(t)
  const first = await fx.start()
  await connect(first)
  const originalSettings = await readFile(fx.settings, 'utf8')
  const config = JSON.parse(originalSettings)
  await first.stop()

  const path = join(fx.app, 'consents.v1.json')
  const stored = JSON.parse(await readFile(path, 'utf8'))
  const record = stored.records[src]
  const legacy = { reads: [], writes: [], dialogs: [], risks: [
    '仅接收 Claude Code 本地 SessionStart 钩子提供的自定义会话名（session_title），按项目和完整会话 ID 匹配。列表和提醒显示脱敏、截断后的名称，仍可能包含私人信息。无自定义名或旧版钩子不显示；不读对话文件、不修改设置。',
  ] }
  record.scope.titles = planOf(src, legacy, record.scope.version)
  await writeFile(path, JSON.stringify(stored))

  const updated = await fx.start()
  const session = randomUUID()
  const title = 'PRIVATE_TITLE_OUTSIDE_GRANT'
  const expectUntitled = (worker, status) => eventually(() => worker.rpc('feed'), f =>
    f.items.some(v => v.ref === session && v.title === 'Claude Code · 无标题' && v.status === status))
  const connected = (worker) => eventually(() => worker.rpc('discover'), rows => row(rows)?.state === 'connected').then(row)
  assert.equal((await connected(updated)).titlesEnabled, false)
  await hook(fx, config, 'UserPromptSubmit', session, { session_title: title })
  await expectUntitled(updated, 'running')
  const plan = await updated.rpc('titlePreview', { src })
  assert.notEqual(plan.planId, record.scope.titles.planId)
  assert.equal(row(await updated.rpc('connect', { selections: [selection({ plan })] })).titlesEnabled, true)
  assert.doesNotMatch(JSON.stringify(updated.pushes), /PRIVATE_TITLE_OUTSIDE_GRANT/u)
  await updated.stop()

  const w = await fx.start({ unverified: true })
  assert.equal((await connected(w)).titlesEnabled, true)
  await hook(fx, config, 'SessionStart', session, { session_title: title })
  await hook(fx, config, 'UserPromptSubmit', session, { session_title: title })
  await expectUntitled(w, 'unknown')
  assert.equal((await w.rpc('feed')).counts.running, 0)
  assert.doesNotMatch(JSON.stringify(w.pushes), /PRIVATE_TITLE_OUTSIDE_GRANT/u)
  assert.equal(await readFile(fx.settings, 'utf8'), originalSettings)
  await w.stop()
})

test('installed Claude Code lifecycle reaches real worker and projection with only a loopback mock model', { skip: !realClaude && 'set RADAR_TEST_REAL_CLAUDE to the absolute installed binary', timeout: 30000 }, async (t) => {
  const fx = await setup(t, { real: true })
  const w = await fx.start()
  assert.equal((await connect(w)).state, 'connected')
  const mock = createServer((req, res) => {
    req.resume()
    req.once('end', () => {
      const message = { id: 'msg_radar_test', type: 'message', role: 'assistant', model: 'claude-sonnet-test', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const rows = [{ type: 'message_start', message }, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'RADAR_TEST' } }, { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } }, { type: 'message_stop' }]
      for (const event of rows) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      res.end()
    })
  })
  await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve))
  t.after(() => { mock.closeAllConnections(); mock.close() })
  const sessions = Array.from({ length: 4 }, () => randomUUID())
  await Promise.all(sessions.map(async (session) => {
    const profile = `(version 1) (allow default) (deny network-outbound) (allow network-outbound (remote ip "localhost:${mock.address().port}") (remote unix-socket (literal "${join(fx.app, socketName)}")))`
    const child = spawn('/usr/bin/sandbox-exec', ['-p', profile, realClaude, '-p', '--session-id', session, '--setting-sources', 'user', '--strict-mcp-config', '--model', 'claude-sonnet-test', '--tools', '', '--output-format', 'json', 'Return RADAR_TEST'], {
      cwd: fx.home, timeout: 12000, env: { HOME: fx.home, USER: 'radar-test', PATH: '/usr/bin:/bin', TMPDIR: fx.root, CLAUDE_CONFIG_DIR: fx.config,
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${mock.address().port}`, ANTHROPIC_API_KEY: 'sk-ant-test-local',
        DISABLE_TELEMETRY: '1', DISABLE_NONESSENTIAL_MODEL_CALLS: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''; child.stdout.on('data', (b) => output += b); child.stderr.resume()
    assert.deepEqual(await once(child, 'close'), [0, null])
    assert.equal(JSON.parse(output).is_error, false)
  }))
  const feed = await eventually(() => w.rpc('feed'), (snap) => snap.items.filter((item) => item.status === 'done').length === sessions.length)
  assert.deepEqual(new Set(feed.items.map(({ src, ref }) => `${src}:${ref}`)), new Set(sessions.map((id) => `${src}:${id}`)))
  for (const session of sessions) assert.ok(w.pushes.some(({ event, data }) => event === 'feed' && data.items.some((item) => item.ref === session && item.status === 'running')))
  assert.equal(w.pushes.filter(({ event }) => event === 'notifications').flatMap(({ data }) => data).length, sessions.length)
  assert.equal((await w.rpc('revoke', { src })).revokePending, false)
  assert.equal(await readFile(fx.settings, 'utf8'), preexisting)
  await w.stop()
})
