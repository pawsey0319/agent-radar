import { execFile } from 'node:child_process'
import { lstat, realpath } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { SOURCES, contractError } from './contract.js'

const exec = promisify(execFile)
const TARGETS = new Map([
  ['dsh', ['DeepSeek Harness.app', 'com.deepseek.dsh']],
  ['workbuddy', ['WorkBuddy.app', 'com.tencent.workbuddy.mac']],
  ['dumate', ['DuMate.app', 'com.baidu.qianfan.desktop']],
])
const plistLimit = 1024 * 1024
const missing = (error) => ['ENOENT', 'ENOTDIR'].includes(error?.code)
const denied = (error) => ['EACCES', 'EPERM'].includes(error?.code)
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino &&
  a.ctimeMs === b.ctimeMs && a.mtimeMs === b.mtimeMs && a.size === b.size

function accountHome() {
  // Unlike os.homedir(), consult the OS account rather than an inherited HOME override.
  try { return userInfo().homedir } catch { return '' }
}

async function bundleMetadata(app, plist) {
  try {
    const dir = await lstat(app)
    if (!dir.isDirectory() || await realpath(app) !== app) return null
    const file = await lstat(plist)
    if (!file.isFile() || file.nlink !== 1 || file.size > plistLimit || await realpath(plist) !== plist) return null
    return [dir, file]
  } catch (error) {
    if (missing(error)) return null
    throw error
  }
}

/** Private worker capability. All overrides are trusted composition/test seams, never RPC params. */
export function createSourceOpener({ nativeExec = exec, platform = process.platform, systemApplications = '/Applications',
  home = platform === 'darwin' ? accountHome() : '', timeoutMs = 5000 } = {}) {
  const lifetime = new AbortController()
  const available = new Map()
  const latest = new Map()
  const opening = new Set()
  let refreshing

  async function verify(src, signal) {
    if (platform !== 'darwin') throw contractError('UNSUPPORTED')
    const [name, bundleId] = TARGETS.get(src)
    const roots = isAbsolute(home) ? [systemApplications, join(home, 'Applications')] : [systemApplications]
    let permissionDenied = false
    for (const root of roots) {
      signal.throwIfAborted()
      const app = join(root, name)
      const plist = join(app, 'Contents', 'Info.plist')
      try {
        const before = await bundleMetadata(app, plist)
        if (!before) continue
        signal.throwIfAborted()
        const { stdout } = await nativeExec('/usr/bin/plutil',
          ['-extract', 'CFBundleIdentifier', 'raw', '-expect', 'string', '-n', '-o', '-', '--', plist],
          { signal, timeout: 1250, maxBuffer: 4096, shell: false })
        if (stdout !== bundleId) continue
        // Never send a different path to Launch Services; fail closed on replacements seen during inspection.
        const after = await bundleMetadata(app, plist)
        if (after && before.every((stat, i) => sameFile(stat, after[i]))) return app
      } catch (error) {
        signal.throwIfAborted()
        if (denied(error)) permissionDenied = true
        else if (error?.killed) throw contractError('TIMEOUT')
      }
    }
    throw contractError(permissionDenied ? 'PERMISSION_DENIED' : 'NOT_INSTALLED')
  }

  async function bounded(fn) {
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(timeoutMs)])
    const abortReason = () => contractError(lifetime.signal.aborted ? 'STOPPED' : 'TIMEOUT')
    if (signal.aborted) throw abortReason()
    let abort
    const cancellation = new Promise((_, reject) => { abort = () => reject(abortReason()) })
    signal.addEventListener('abort', abort, { once: true })
    try { return await Promise.race([fn(signal), cancellation]) }
    catch (error) { throw signal.aborted ? abortReason() : error }
    finally { signal.removeEventListener('abort', abort) }
  }

  function track(src) {
    const token = Symbol()
    latest.set(src, token)
    return (ready) => { if (!lifetime.signal.aborted && latest.get(src) === token) available.set(src, ready) }
  }

  function refresh() {
    if (refreshing) return refreshing
    refreshing = Promise.all(Array.from(TARGETS.keys(), async (src) => {
      const save = track(src)
      try { await bounded((signal) => verify(src, signal)); save(true) } catch { save(false) }
    })).finally(() => { refreshing = undefined })
    return refreshing
  }

  async function open(src) {
    if (!SOURCES.includes(src)) throw contractError('INVALID_REQUEST')
    if (!TARGETS.has(src) || opening.has(src)) throw contractError('ACTION_UNAVAILABLE')
    if (lifetime.signal.aborted) throw contractError('STOPPED')
    opening.add(src)
    const save = track(src)
    // Hold the duplicate fence until native work actually settles, even if its reply times out.
    const perform = async (signal) => {
      let app
      try {
        app = await verify(src, signal)
        signal.throwIfAborted()
        save(true)
      } catch (error) {
        save(false)
        throw error
      }
      try {
        await nativeExec('/usr/bin/open', ['-a', app], { signal, timeout: 2000, maxBuffer: 4096, shell: false })
      } catch (error) {
        signal.throwIfAborted()
        if (denied(error)) throw contractError('PERMISSION_DENIED')
        throw contractError(error?.killed ? 'TIMEOUT' : 'LAUNCH_FAILED')
      }
      return { status: 'opened-app', src }
    }
    try { return await bounded((signal) => perform(signal).finally(() => opening.delete(src))) }
    catch (error) {
      if (error.code === 'TIMEOUT') save(false)
      throw error
    }
  }

  return Object.freeze({ open, refresh, canOpen: (src) => available.get(src) === true, stop: () => lifetime.abort() })
}
