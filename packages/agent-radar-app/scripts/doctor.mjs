#!/usr/bin/env node
// AR-SA-13 read-only self-check for a source-installed Agent Radar.
// It never starts the app, never writes files, and never reads agent accounts or task content.
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'

const BUNDLE_ID = 'dev.agent-radar.standalone.local'
const SOURCE_FACTORIES = {
  'claude-code': 'createClaudeCodeAdapter',
  codex: 'createCodexAdapter',
  'claude-desktop': 'createClaudeDesktopAdapter',
  workbuddy: 'createWorkBuddyAdapter',
  dumate: 'createDuMateAdapter',
  dsh: 'createDshAdapter',
}

const argv = process.argv.slice(2)
let app = join(homedir(), 'Applications', 'Agent Radar.app')
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i]
  if (arg === '--app') {
    if (i + 1 >= argv.length || !argv[i + 1]) {
      console.error('用法: node doctor.mjs [--app <Agent Radar.app>]')
      process.exit(1)
    }
    app = argv[++i]
  } else if (arg === '-h' || arg === '--help') {
    console.log('用法: node packages/agent-radar-app/scripts/doctor.mjs [--app <Agent Radar.app>]')
    process.exit(0)
  } else {
    console.error(`未知参数: ${arg}`)
    process.exit(1)
  }
}

const checks = []
function record(id, ok, detail) { checks.push({ id, ok, detail }) }
function run(command, args, options = {}) {
  return spawnSync(command, args, { encoding: 'utf8', timeout: 15_000, ...options })
}
function mode(st) { return (st.mode & 0o777).toString(8).padStart(3, '0') }

const plist = join(app, 'Contents', 'Info.plist')
const executable = join(app, 'Contents', 'MacOS', 'AgentRadar')
const resources = join(app, 'Contents', 'Resources')
let bundleId = ''

// 1. App bundle exists and is this project's bundle.
if (!existsSync(app) || !lstatSync(app).isDirectory()) {
  record('app', false, `未找到 App：${app}`)
} else if (!existsSync(plist)) {
  record('app', false, `缺少 Contents/Info.plist：${app}`)
} else {
  const id = run('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', plist])
  bundleId = (id.stdout || '').trim()
  if (id.status !== 0 || !bundleId) record('app', false, '无法读取 CFBundleIdentifier')
  else if (bundleId !== BUNDLE_ID) record('app', false, `Bundle ID 不符：${bundleId}`)
  else if (!existsSync(executable) || !lstatSync(executable).isFile()) record('app', false, '缺少 Contents/MacOS/AgentRadar')
  else record('app', true, `存在且 Bundle ID=${bundleId}`)
}

// 2. Host architecture and ad-hoc (linker-signed) signature are valid.
if (!bundleId) {
  record('arch-signature', false, 'App 不可用，跳过架构/签名')
} else {
  const host = (run('/usr/bin/uname', ['-m']).stdout || '').trim()
  const expected = host === 'arm64' ? 'arm64' : 'x86_64'
  const file = run('/usr/bin/file', [executable])
  const archOk = file.status === 0 && (file.stdout || '').includes(expected)
  const verify = run('/usr/bin/codesign', ['--verify', '--ignore-resources', app])
  const display = run('/usr/bin/codesign', ['-d', '--verbose=4', app])
  const displayText = `${display.stdout || ''}${display.stderr || ''}`
  const adhoc = display.status === 0 && displayText.includes('Signature=adhoc')
  if (!archOk) record('arch-signature', false, `Mach-O 架构不是 ${expected}：${(file.stdout || '').trim()}`)
  else if (verify.status !== 0) record('arch-signature', false, `codesign --verify 失败：${(verify.stderr || '').trim().split('\n')[0]}`)
  else if (!adhoc) record('arch-signature', false, '未发现 ad-hoc 签名')
  else record('arch-signature', true, `${expected}；ad-hoc 签名校验通过（无 Developer ID）`)
}

// 3. Bundled Node is executable, Darwin, >= 22.
if (!bundleId) {
  record('bundled-node', false, 'App 不可用，跳过内置 Node')
} else {
  const node = join(resources, 'node', 'bin', 'node')
  if (!existsSync(node) || !lstatSync(node).isFile()) record('bundled-node', false, `缺少内置 Node：${node}`)
  else {
    const probe = run(node, ['-p', 'process.versions.node + ":" + process.platform + ":" + process.arch'],
      { env: { PATH: '/usr/bin:/bin' } })
    const [version = '', platform = '', arch = ''] = (probe.stdout || '').trim().split(':')
    const host = (run('/usr/bin/uname', ['-m']).stdout || '').trim()
    const expectedArch = host === 'arm64' ? 'arm64' : 'x64'
    const major = Number.parseInt(version.split('.')[0], 10)
    if (probe.status !== 0) record('bundled-node', false, `无法执行：${(probe.stderr || '').trim().split('\n')[0]}`)
    else if (!(major >= 22)) record('bundled-node', false, `版本过低：${version}（需要 >= 22）`)
    else if (platform !== 'darwin' || arch !== expectedArch) record('bundled-node', false, `平台不符：${platform}:${arch}，主机 ${host}`)
    else record('bundled-node', true, `${version} darwin:${arch}`)
  }
}

// 4. All six source registrations are present in the shipped runtime.
if (!bundleId) {
  record('sources', false, 'App 不可用，跳过六源注册')
} else {
  const contract = join(resources, 'runtime', 'src', 'contract.js')
  const assembly = join(resources, 'runtime', 'src', 'assembly.js')
  const missing = []
  if (!existsSync(contract)) missing.push('contract.js')
  if (!existsSync(assembly)) missing.push('assembly.js')
  const contractText = existsSync(contract) ? readFileSync(contract, 'utf8') : ''
  const assemblyText = existsSync(assembly) ? readFileSync(assembly, 'utf8') : ''
  for (const [id, factory] of Object.entries(SOURCE_FACTORIES)) {
    if (!existsSync(join(resources, 'runtime', 'src', 'providers', `${id}.js`))) missing.push(`providers/${id}.js`)
    if (!new RegExp(`(?:'|")?${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:'|")?\\s*:`).test(contractText)) missing.push(`contract:${id}`)
    if (!assemblyText.includes(factory)) missing.push(`assembly:${factory}`)
  }
  if (missing.length) record('sources', false, `缺少：${missing.join(', ')}`)
  else record('sources', true, Object.keys(SOURCE_FACTORIES).join(', '))
}

// 5. Private Claude Code socket, if active, is a 0600 unix socket.
const support = bundleId ? join(homedir(), 'Library', 'Application Support', bundleId) : ''
if (!bundleId) {
  record('socket', false, 'App 不可用，跳过私有 socket')
} else {
  const socket = join(support, 'claude-code.v1.sock')
  if (!existsSync(socket)) record('socket', true, '未激活（无授权 Claude Code 来源或 App 未运行），不存在可检查的 socket')
  else {
    const st = lstatSync(socket)
    if (!st.isSocket()) record('socket', false, `不是 unix socket：${socket}`)
    else if ((st.mode & 0o777) !== 0o600) record('socket', false, `权限为 ${mode(st)}，应为 600：${socket}`)
    else record('socket', true, `0600 unix socket：${socket}`)
  }
}

// 6. Leftover writer lock is well-formed and not held by a live process.
if (!bundleId) {
  record('lock', false, 'App 不可用，跳过锁检查')
} else {
  const lock = join(support, '.radar-worker.v1.lock')
  if (!existsSync(lock)) record('lock', true, '无残留锁文件')
  else {
    const st = lstatSync(lock)
    if (!st.isFile()) record('lock', false, `不是普通文件：${lock}`)
    else if ((st.mode & 0o777) !== 0o600 || st.nlink !== 1) record('lock', false, `权限/链接数异常：mode ${mode(st)}, nlink ${st.nlink}`)
    else {
      const lsof = run('/usr/sbin/lsof', ['-t', lock])
      const held = (lsof.stdout || '').trim()
      if (held) record('lock', false, `锁仍被进程持有：${held}（先退出 Agent Radar）`)
      else record('lock', true, '残留锁未被持有，下次启动可复用')
    }
  }
}

console.log('Agent Radar doctor（只读）')
console.log(`App: ${app}`)
checks.forEach((check, index) => {
  console.log(`${check.ok ? 'PASS' : 'FAIL'}  ${index + 1}/6 ${check.id.padEnd(13)} ${check.detail}`)
})
const passed = checks.filter((check) => check.ok).length
console.log(`\n${passed}/6 PASS`)
process.exit(passed === checks.length ? 0 : 1)
