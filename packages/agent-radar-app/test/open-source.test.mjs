import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { createSourceOpener } from '../src/open-source.js'
import { runWorker } from '../src/worker.js'

const targets = {
  dsh: ['DeepSeek Harness.app', 'com.deepseek.dsh'],
  workbuddy: ['WorkBuddy.app', 'com.tencent.workbuddy.mac'],
  dumate: ['DuMate.app', 'com.baidu.qianfan.desktop'],
}
const plistFor = (app) => join(app, 'Contents', 'Info.plist')
const exec = promisify(execFile)

async function fixtures(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'radar open-source '))
  t.after(() => rm(root, { recursive: true, force: true }))
  const systemApplications = join(root, 'System Apps')
  const home = join(root, 'Account Home')
  const builtin = []
  const opens = []
  const appPath = (src, directory = systemApplications) => join(directory, targets[src][0])
  async function install(src, identifier = targets[src][1], directory) {
    const app = appPath(src, directory)
    const info = plistFor(app)
    await mkdir(dirname(info), { recursive: true })
    await writeFile(info, identifier)
    return app
  }
  async function fakeExec(file, args, options) {
    assert.equal(options.shell, false)
    assert.ok(options.signal instanceof AbortSignal)
    assert.equal(options.maxBuffer, 4096)
    if (file === '/usr/bin/plutil') {
      assert.deepEqual(args.slice(0, -1), ['-extract', 'CFBundleIdentifier', 'raw', '-expect', 'string', '-n', '-o', '-', '--'])
      builtin.push(args.at(-1))
      return { stdout: await readFile(args.at(-1), 'utf8') }
    }
    assert.equal(file, '/usr/bin/open')
    assert.deepEqual(args, ['-a', args[1]])
    opens.push(args[1])
    return { stdout: '' }
  }
  return { root, home, appPath, install, builtin, opens, fakeExec,
    options: { platform: 'darwin', systemApplications, home, nativeExec: fakeExec } }
}

function pipeFixture(t, sourceOpenOptions) {
  const input = new PassThrough()
  const output = new PassThrough()
  const pending = new Map()
  const worker = runWorker({ input, output, sourceOpenOptions })
  const lines = createInterface({ input: output, crlfDelay: Infinity })
  lines.on('line', (line) => {
    const reply = JSON.parse(line)
    if (reply.event) return
    const resolve = pending.get(reply.id)
    pending.delete(reply.id)
    resolve?.(reply)
  })
  t.after(async () => { await worker.close(); lines.close(); output.end(); input.end() })
  let seq = 0
  return async (method, params) => {
    const id = ++seq
    const reply = new Promise((resolve) => { pending.set(id, resolve) })
    input.write(JSON.stringify({ id, method, params }) + '\n')
    const { id: replyId, ...data } = await reply
    assert.equal(replyId, id)
    return data
  }
}

test('Cowork pipe preview cannot grant, invoke or supply a destination', { timeout: 5000 }, async (t) => {
  const ask = pipeFixture(t, { platform: 'linux' })
  const { result: plan } = await ask('coworkActionPreview')
  assert.equal(plan.reason, 'MAPPING_UNVERIFIED')
  assert.equal(plan.canAccept, false)
  assert.equal(plan.authorized, false)
  assert.deepEqual(plan.reads, [])
  assert.deepEqual(await ask('coworkActionPreview', { path: '/arbitrary' }), { ok: false, code: 'INVALID_REQUEST' })
  assert.deepEqual(await ask('coworkActionDecline', { planId: plan.planId, allow: true }), { ok: false, code: 'INVALID_REQUEST' })
  assert.deepEqual(await ask('coworkActionAccept', { planId: plan.planId }), { ok: false, code: 'INVALID_REQUEST' })
  assert.equal((await ask('coworkActionDecline', { planId: plan.planId })).result.decision, 'declined')
  assert.deepEqual(await ask('coworkActionDecline', { planId: plan.planId }), { ok: false, code: 'PLAN_EXPIRED' })
  assert.equal((await ask('diagnostics')).result.find(row => row.src === 'claude-desktop').authorized, false)
})

test('app-only worker RPC accepts exactly the three sources and does not modify consent, invoke, or feed', { timeout: 5000 }, async (t) => {
  const f = await fixtures(t)
  const apps = new Map()
  for (const src of Object.keys(targets)) apps.set(src, await f.install(src))
  const ask = pipeFixture(t, f.options)
  const { result: before } = await ask('discover')
  const feed = await ask('feed')
  assert.equal(f.opens.length, 0)
  assert.deepEqual(before.filter(r => r.canOpenSource).map(r => r.src).sort(), [...apps.keys()].sort())
  assert.ok(before.every(r => r.authorized === false && r.actions.length === 0))
  for (const [src] of apps) {
    const priorChecks = f.builtin.length
    assert.deepEqual(await ask('openSource', { src }), { ok: true, result: { status: 'opened-app', src } })
    assert.equal(f.builtin.length, priorChecks + 1)
    assert.deepEqual(await ask('invoke', { src, action: 'open', ref: 'fake-root', expected: {id:'fake-root',instanceId:null,turnKey:null} }), { ok: false, code: 'NOT_CONNECTED' })
  }
  for (const src of ['codex', 'claude-desktop', 'claude-code']) {
    assert.deepEqual(await ask('openSource', { src }), { ok: false, code: 'ACTION_UNAVAILABLE' })
  }
  for (const params of [undefined, null, [], {}, { src: ['dsh'] }, { src: '/Applications/DeepSeek Harness.app' },
    { src: 'dsh://jump' }, { src: '__proto__' }, { src: 'dsh', args: ['--args', 'foo'] },
    { src: 'dsh', ref: 'fake-root' }, { src: 'dumate', url: 'https://example.invalid' }, { src: 'workbuddy', path: apps.get('dsh') }]) {
    assert.deepEqual(await ask('openSource', params), { ok: false, code: 'INVALID_REQUEST' })
  }
  assert.deepEqual(f.opens, [...apps.values()])
  assert.deepEqual(await ask('diagnostics'), { ok: true, result: before })
  assert.deepEqual(await ask('feed'), feed)
})

test('unverified bundles never advertise capability; a stale positive is rechecked on click', { timeout: 5000 }, async (t) => {
  const f = await fixtures(t)
  const dsh = await f.install('dsh')
  await f.install('dumate', 'com.baidu.qianfan.desktop.other')
  const ask = pipeFixture(t, f.options)
  const diagnostics = (rows, src) => rows.find(r => r.src === src).canOpenSource
  const { result: found } = await ask('discover')
  assert.equal(diagnostics(found, 'dsh'), true)
  assert.equal(diagnostics(found, 'dumate'), false)
  assert.equal(diagnostics(found, 'workbuddy'), false)
  assert.deepEqual(await ask('openSource', { src: 'dumate' }), { ok: false, code: 'NOT_INSTALLED' })
  await writeFile(plistFor(dsh), targets.workbuddy[1])
  assert.deepEqual(await ask('openSource', { src: 'dsh' }), { ok: false, code: 'NOT_INSTALLED' })
  assert.equal(diagnostics((await ask('diagnostics')).result, 'dsh'), false)
  assert.deepEqual(f.opens, [])
  const accountApp = await f.install('dsh', targets.dsh[1], join(f.home, 'Applications'))
  assert.equal(diagnostics((await ask('discover')).result, 'dsh'), true)
  assert.equal((await ask('openSource', { src: 'dsh' })).ok, true)
  assert.deepEqual(f.opens, [accountApp])
})

test('symlinks in the bundle path or plist path and replacements during validation fail closed', async (t) => {
  const f = await fixtures(t)
  const outside = join(f.root, 'Elsewhere')
  const realApp = await f.install('dsh', targets.dsh[1], outside)
  const appLink = f.appPath('dsh')
  await mkdir(dirname(appLink))
  await symlink(realApp, appLink)
  const plistLink = plistFor(await f.install('dumate'))
  await rm(plistLink)
  await symlink(plistFor(realApp), plistLink)
  const workbuddy = await f.install('workbuddy')
  const nativeExec = async (file, args, options) => {
    const result = await f.fakeExec(file, args, options)
    if (args.at(-1) === plistFor(workbuddy)) {
      await rename(plistFor(workbuddy), join(dirname(plistFor(workbuddy)), 'Old.plist'))
      await writeFile(plistFor(workbuddy), targets.workbuddy[1])
    }
    return result
  }
  const opener = createSourceOpener({ ...f.options, nativeExec })
  for (const src of Object.keys(targets)) await assert.rejects(opener.open(src), { code: 'NOT_INSTALLED' })
  assert.deepEqual(f.builtin, [plistFor(workbuddy)])
  assert.deepEqual(f.opens, [])
})

test('launch failure reports a bounded code without leaking paths and rejects concurrent duplicate requests', { timeout: 5000 }, async (t) => {
  const f = await fixtures(t)
  const app = await f.install('dsh')
  let reachedOpen
  const reached = new Promise((resolve) => { reachedOpen = resolve })
  let failOpen
  const launch = new Promise((_, reject) => { failOpen = reject })
  const ask = pipeFixture(t, { ...f.options, nativeExec: async (file, args, options) => {
    const reply = await f.fakeExec(file, args, options)
    if (file !== '/usr/bin/open') return reply
    reachedOpen()
    return launch
  } })
  const first = ask('openSource', { src: 'dsh' })
  await reached
  assert.deepEqual(await ask('openSource', { src: 'dsh' }), { ok: false, code: 'ACTION_UNAVAILABLE' })
  failOpen(new Error(`LaunchServices rejected ${app}`))
  assert.deepEqual(await first, { ok: false, code: 'LAUNCH_FAILED' })
  assert.deepEqual(f.opens, [app])
})

test('timeout or shutdown during validation cannot cause a late launch', async (t) => {
  const f = await fixtures(t)
  await f.install('dsh')
  for (const interrupt of ['TIMEOUT', 'STOPPED']) {
    let validating
    const reached = new Promise((resolve) => { validating = resolve })
    let finish
    const probe = new Promise((resolve) => { finish = resolve })
    const opener = createSourceOpener({ ...f.options, timeoutMs: interrupt === 'TIMEOUT' ? 200 : 5000,
      nativeExec: async (file, args, options) => {
        if (file === '/usr/bin/open') return f.fakeExec(file, args, options)
        validating()
        return probe
      } })
    const opening = opener.open('dsh')
    await reached
    if (interrupt === 'STOPPED') opener.stop()
    await Promise.all([assert.rejects(opening, { code: interrupt }), delay(interrupt === 'TIMEOUT' ? 225 : 0)])
    if (interrupt === 'TIMEOUT') await assert.rejects(opener.open('dsh'), { code: 'ACTION_UNAVAILABLE' })
    finish({ stdout: targets.dsh[1] })
    await delay(5)
    assert.equal(opener.canOpen('dsh'), false)
  }
  assert.deepEqual(f.opens, [])
})

test('unsupported platform does not inspect or launch anything', async () => {
  const opener = createSourceOpener({ platform: 'linux', nativeExec: () => assert.fail('native command called') })
  await opener.refresh()
  assert.equal(opener.canOpen('dsh'), false)
  await assert.rejects(opener.open('dsh'), { code: 'UNSUPPORTED' })
})

test('macOS plutil can extract the exact typed identifier from a binary fixture', { skip: process.platform !== 'darwin' }, async (t) => {
  const f = await fixtures(t)
  const app = await f.install('dsh')
  const plist = plistFor(app)
  await exec('/usr/bin/plutil', ['-create', 'xml1', plist])
  await exec('/usr/bin/plutil', ['-insert', 'CFBundleIdentifier', '-string', targets.dsh[1], plist])
  await exec('/usr/bin/plutil', ['-convert', 'binary1', plist])
  const opener = createSourceOpener({ ...f.options, nativeExec: (file, args, options) =>
    file === '/usr/bin/plutil' ? exec(file, args, options) : f.fakeExec(file, args, options) })
  assert.deepEqual(await opener.open('dsh'), { status: 'opened-app', src: 'dsh' })
  assert.deepEqual(f.opens, [app])
})
