// Explicit local run, not part of default npm test. No user account or live auth.
// Usage: node test/codex-macos-check.mjs /absolute/path/to/installed/codex
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createRuntime } from '../src/runtime.js'
import { createCodexAdapter } from '../src/providers/codex.js'
import { createStandaloneProjection } from '../../radar-core/src/standalone-projection.js'

const bin = process.argv[2]
assert.ok(process.platform === 'darwin' && bin && isAbsolute(bin))
const version = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 2000 }).stdout.trim().replace(/^codex-cli /u, '')
assert.ok(version)
const dir = mkdtempSync(join(realpathSync(tmpdir()), 'radar-codex-macos-'))
const codexHome = join(dir, 'codex'), appSupportDirectory = join(dir, 'support')
mkdirSync(codexHome, { mode: 0o700 })
let requests = 0
const childProbe = process.env.RADAR_CODEX_CHILD_PROBE === '1'
const seenToolNames = new Set()
const activeChildren = new Set()
const server = createServer((request, reply) => {
  if (request.method !== 'POST' || !request.url?.endsWith('/responses')) { reply.writeHead(404).end(); return }
  const body = []
  request.on('data', (chunk) => { if (childProbe) body.push(chunk) })
  request.on('end', async () => {
    requests++
    const input = childProbe ? JSON.parse(Buffer.concat(body).toString('utf8')) : {}
    const specs = (input.tools ?? []).flatMap((tool) => tool.type === 'namespace' ? (tool.tools ?? []).map((inner) => ({ ...inner, namespace: tool.name })) : [tool])
    for (const tool of specs) seenToolNames.add(tool.name)
    const spawnTool = specs.find((tool) => tool.name === 'spawn_agent')
    reply.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = (data) => reply.write(`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`)
    const item = { type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'OK', annotations: [] }] }
    send({ type: 'response.created', response: { id: 'resp_fixture', output: [] } })
    await delay(250)
    if (childProbe && spawnTool && requests === 1) {
      const params = spawnTool.parameters?.properties ?? {}
      const args = Object.hasOwn(params, 'message') ? { message: 'Reply only OK; do not call tools.' } : { task: 'Reply only OK; do not call tools.' }
      if (Object.hasOwn(params, 'task_name')) args.task_name = 'radar_fixture_child'
      const call = { type: 'function_call', name: 'spawn_agent', ...(spawnTool.namespace ? { namespace: spawnTool.namespace } : {}), call_id: 'call_fixture', id: 'call_item_fixture', status: 'completed', arguments: JSON.stringify(args) }
      send({ type: 'response.output_item.added', output_index: 0, item: { ...call, status: 'in_progress', arguments: '' } })
      send({ type: 'response.function_call_arguments.delta', output_index: 0, item_id: call.id, delta: call.arguments })
      send({ type: 'response.output_item.done', output_index: 0, item: call })
      send({ type: 'response.completed', response: { id: 'resp_fixture', status: 'completed', output: [call], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } })
      reply.end(); return
    }
    send({ type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } })
    send({ type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: 'OK' })
    send({ type: 'response.output_item.done', output_index: 0, item })
    send({ type: 'response.completed', response: { id: 'resp_fixture', status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } })
    reply.end()
  })
})
await new Promise((done) => server.listen(0, '127.0.0.1', done))
const cwd = join(dir, 'work'); mkdirSync(cwd)
const config = join(codexHome, 'config.toml')
const sentinel = join(dir, 'old-notify-output')
const reporter = join(dir, 'old-notify.mjs')
writeFileSync(reporter, "import { appendFileSync } from 'node:fs'; appendFileSync(process.argv[2], JSON.stringify({arg:process.argv[3],type:JSON.parse(process.argv[4]).type})+'\\n')\n")
const baseline = `model = "gpt-5.4"\nmodel_provider = "fixture"\napproval_policy = "never"\nnotify = ${JSON.stringify([process.execPath, reporter, sentinel, 'original argv'])} # preserved\n[model_providers.fixture]\nname = "isolated fixture"\nbase_url = "http://127.0.0.1:${server.address().port}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n[analytics]\nenabled = false\n`
writeFileSync(config, baseline, { mode: 0o600 })
const events = [], notices = []
const projection = createStandaloneProjection()
const runtime = createRuntime({ adapters: [createCodexAdapter({ appSupportDirectory, codexHome, pollMs: 40,
  inspectInstall: () => ({ installed: true, running: false, version }) })], onNotifications: (rows) => notices.push(...rows), projection: {
  ...projection,
  ingest: (row, meta) => { events.push({ row, meta }); return projection.ingest(row, meta) },
} })
try {
  const initial = (await runtime.start()).find((row) => row.src === 'codex')
  assert.equal(initial.state, 'not-running')
  assert.equal(readFileSync(config, 'utf8'), baseline)
  const connected = (await runtime.connect([{ src: 'codex', planId: initial.plan.planId, allow: true }])).find((row) => row.src === 'codex')
  assert.equal(connected.state, 'connected')
  const env = { HOME: dir, CODEX_HOME: codexHome, PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', TMPDIR: dir }
  const runTurn = async () => {
    const args = ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', '--strict-config', '--json']
    if (childProbe) args.push('--enable', 'multi_agent_v2')
    const ref = spawn(bin, [...args, childProbe ? 'Spawn one local agent to reply OK.' : 'Reply only OK; do not call tools.'], { env, cwd, stdio: ['ignore', 'pipe', 'pipe'], signal: AbortSignal.timeout(20_000) })
    activeChildren.add(ref)
    ref.once('close', () => activeChildren.delete(ref))
    // Never print model text or credential-like strings; only status/structural evidence.
    ref.stdout.resume(); ref.stderr.resume()
    const { code, signal } = await new Promise((done, reject) => { ref.once('error', reject); ref.once('close', (code, signal) => done({ code, signal })) })
    assert.equal(code, 0, `real CLI exit: ${code}/${signal}; requests ${requests}`)
  }
  const rootsExpected = childProbe ? 1 : 2
  await Promise.all(Array.from({ length: rootsExpected }, runTurn))
  const liveRoots = (state) => new Set(events.filter(({ row, meta }) => row.root && row.state === state && !meta.replay).map(({ row }) => row.sessionId))
  for (let i = 0; i < 100 && (liveRoots('done').size < rootsExpected ||
    (childProbe && !events.some(({ row, meta }) => row.parentId && !meta.replay))); i++) await delay(40)
  assert.equal(liveRoots('done').size, rootsExpected)
  assert.equal(liveRoots('running').size, rootsExpected)
  const childRows = events.filter(({ row, meta }) => row.parentId && !meta.replay)
  assert.equal(runtime.feed().items.length, rootsExpected)
  assert.equal(notices.length, rootsExpected)
  if (childProbe) {
    assert.ok(childRows.length > 0, `missing real child rollout; requests=${requests}, agent tool candidates=${[...seenToolNames].filter((name) => typeof name === 'string' && /agent|spawn|delegate/iu.test(name)).join(',')}`)
    assert.ok(childRows.every(({ row }) => liveRoots('running').has(row.parentId) && !row.root))
    assert.equal(runtime.feed().items[0].children.length, 1)
  }
  let calls = []
  for (let i = 0; i < 100 && calls.length < rootsExpected; i++) {
    try { calls = readFileSync(sentinel, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) } catch {}
    if (calls.length < 2) await delay(40)
  }
  if (!childProbe) assert.equal(calls.length, rootsExpected)
  assert.ok(calls.length >= rootsExpected && calls.every((call) => call.arg === 'original argv' && call.type === 'agent-turn-complete'))
  assert.equal((await runtime.revoke('codex')).revokePending, false)
  assert.equal(readFileSync(config, 'utf8'), baseline)
  console.log(JSON.stringify({ platform: process.platform, codexVersion: version, loopbackResponses: requests,
    distinctLiveRootThreads: rootsExpected, liveChildEvents: childRows.length,
    projectedRootRows: rootsExpected, projectedNestedChildRows: childProbe ? 1 : 0, terminalNotifications: notices.length,
    observedOldNotifyCalls: calls.length, exactBaselineAfterRevoke: true,
    source: 'actual CLI; local deterministic model response; isolated synthetic home; not desktop or signing proof' }))
} finally {
  for (const child of activeChildren) child.kill()
  await runtime.stop()
  server.closeAllConnections(); await new Promise((done) => server.close(done))
  rmSync(dir, { recursive: true, force: true })
}
