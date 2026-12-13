import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { mkdir, mkdtemp, readFile, lstat, writeFile, realpath, rm, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { events, socketName } from '../src/providers/claude-code-hook.js'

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
  async function start() {
    const child = spawn(process.execPath, [workerFile, home, app, claude], { cwd: root, env: {}, stdio: ['pipe', 'pipe', 'pipe'] })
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
  for (const action of ['open', 'resume', 'dispatch', 'approve', 'answer']) await w.rpc('invoke', { src, action, ref: session }, 'ACTION_UNAVAILABLE')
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
